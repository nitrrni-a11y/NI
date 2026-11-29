import crypto from 'node:crypto';
import axios from 'axios';
import Document from '../models/Document.js';
import ProcessingJob from '../models/ProcessingJob.js';
import { computeHash } from './articleExtractor.js';

// Comprehensive regex to match YouTube video IDs from all standard URL forms
const YOUTUBE_REGEX = /(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i;

/**
 * Safely extract the 11-character YouTube video ID from supported URL forms
 */
export const extractVideoId = (url) => {
  if (!url || typeof url !== 'string') return null;
  const cleaned = url.trim();

  const match = cleaned.match(YOUTUBE_REGEX);
  if (match && match[1]) {
    return match[1];
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.hostname.includes('youtube.com')) {
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) {
        return v;
      }
    } else if (parsed.hostname === 'youtu.be') {
      const part = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      if (part && /^[a-zA-Z0-9_-]{11}$/.test(part)) {
        return part;
      }
    }
  } catch {
    // Ignore URL parse errors
  }

  return null;
};

const YOUTUBE_429_FRIENDLY_MSG =
  'YouTube rate-limited this cloud server IP (HTTP 429). Please retry in a minute or run extraction locally.';

const isYouTubeRateLimitError = (err) => {
  if (!err) return false;
  if (err.status === 429 || err.response?.status === 429) return true;
  const msg = String(err.message || '');
  return /(429|YOUTUBE_RATE_LIMITED_429|IpBlocked|RequestBlocked|TooManyRequests|too many requests|blocking requests from your ip)/i.test(msg);
};

/**
 * Fallback YouTube transcript extraction via Apify when cloud datacenter IPs are blocked (HTTP 429).
 */
const extractTranscriptViaApify = async (canonicalUrl, videoId) => {
  const token = (process.env.APIFY_API_TOKEN || '').trim();
  if (!token) {
    throw new Error('APIFY_API_TOKEN not configured');
  }

  const endpoint = 'https://api.apify.com/v2/acts/pintostudio~youtube-transcript-scraper/run-sync-get-dataset-items';
  const response = await axios.post(
    endpoint,
    { videoUrl: canonicalUrl },
    {
      params: { token, timeout: 60 },
      headers: { 'Content-Type': 'application/json' },
      timeout: 70000,
    }
  );

  const items = Array.isArray(response.data) ? response.data : [];
  if (items.length === 0) {
    throw new Error('Apify transcript scraper returned no items');
  }

  // Handle both [{ data: [{ text, start, dur }] }] and flat [{ text, start, dur }] or [{ transcript }]
  let segments = [];
  let title = '';
  let author = '';
  let publicationDate = null;
  let languageCode = 'en';

  const first = items[0];
  if (first && typeof first === 'object') {
    title = first.title || first.videoTitle || '';
    author = first.channelName || first.author || first.uploader || '';
    publicationDate = first.uploadDate || first.publishedAt || null;
    languageCode = first.language || first.languageCode || 'en';

    if (Array.isArray(first.data)) {
      segments = first.data;
    } else if (Array.isArray(first.transcript)) {
      segments = first.transcript;
    } else if (typeof first.transcript === 'string') {
      segments = [{ text: first.transcript }];
    } else if (typeof first.text === 'string') {
      segments = items;
    }
  }

  const rawText = segments
    .map((s) => (typeof s === 'string' ? s : (s?.text || '')))
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .trim();

  if (!rawText) {
    throw new Error('Apify returned empty transcript text');
  }

  const charCount = rawText.length;
  const wordCount = rawText.split(/\s+/).filter(Boolean).length;
  const estimatedReadingMinutes = Math.max(1, Math.round(wordCount / 200));

  return {
    success: true,
    video_id: videoId,
    url: canonicalUrl,
    title,
    author,
    publication_date: publicationDate,
    duration_seconds: null,
    raw_text: rawText,
    detected_language: languageCode,
    language_name: languageCode.toLowerCase().startsWith('en') ? 'English' : languageCode,
    is_generated: false,
    char_count: charCount,
    word_count: wordCount,
    estimated_reading_minutes: estimatedReadingMinutes,
    source: 'YouTube',
    source_type: 'YouTube Video',
    transcript: {
      success: true,
      status: 'available',
      raw_text: rawText,
      text: rawText,
      language: languageCode,
      detected_language: languageCode,
      language_name: languageCode.toLowerCase().startsWith('en') ? 'English' : languageCode,
      is_generated: false,
      char_count: charCount,
      word_count: wordCount,
      charCount,
      wordCount,
      estimated_reading_minutes: estimatedReadingMinutes,
      error: null,
    },
    comments: null,
    extraction_provider: 'apify_fallback',
  };
};

/**
 * Orchestrate YouTube data extraction (transcript, comments, or both).
 * Uses Apify directly as primary when APIFY_API_TOKEN is configured (for transcript extraction),
 * falling back to the Python AI service only if APIFY_API_TOKEN is missing or Apify fails.
 */
export const extractYouTubeData = async ({
  url,
  extractTranscript = true,
  extractComments = false,
  maxComments = 50,
  skipPython = false
}) => {
  const videoId = extractVideoId(url);
  if (!videoId) {
    throw new Error('Invalid YouTube URL. Please provide a valid link (e.g., https://www.youtube.com/watch?v=... or https://youtu.be/...).');
  }

  if (!extractTranscript && !extractComments) {
    throw new Error('At least one extraction option (Transcript or Comments) must be selected.');
  }

  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const hasApifyToken = Boolean(process.env.APIFY_API_TOKEN && process.env.APIFY_API_TOKEN.trim());
  const aiService = (await import('./aiService.js')).default;

  // 1. Apify-first path whenever APIFY_API_TOKEN is configured and transcript is requested
  if (extractTranscript && hasApifyToken) {
    try {
      const apifyResult = await extractTranscriptViaApify(canonicalUrl, videoId);
      console.log(`[YouTube-Extract] Succeeded via primary Apify extractor for ${videoId}.`);

      // If comments were also requested, fetch comments only from Python without re-extracting transcript
      if (extractComments) {
        try {
          const commentsRes = await aiService.extractYouTubeData(canonicalUrl, {
            extractTranscript: false,
            extractComments: true,
            maxComments: Number(maxComments) || 50
          });
          apifyResult.comments = commentsRes?.comments || null;
          apifyResult.title = apifyResult.title || commentsRes?.title || '';
          apifyResult.author = apifyResult.author || commentsRes?.author || '';
          apifyResult.publication_date = apifyResult.publication_date || commentsRes?.publication_date || null;
        } catch (commentErr) {
          console.warn(`[YouTube-Extract] Comment extraction failed for ${videoId}:`, commentErr.message);
          apifyResult.comments = { success: false, status: 'failed', comments: [], count: 0, error: commentErr.message };
        }
      }

      return {
        ...apifyResult,
        usedApifyFallback: false,
        extraction_provider: 'apify_primary',
      };
    } catch (apifyErr) {
      console.warn(`[YouTube-Extract] Primary Apify extraction failed for ${videoId} (${apifyErr.message}); ${skipPython ? 'skipping Python fallback.' : 'falling back to Python AI service.'}`);
      if (skipPython) {
        const err = new Error(apifyErr.message || YOUTUBE_429_FRIENDLY_MSG);
        err.pythonRateLimited = true;
        throw err;
      }
    }
  }

  // 2. Fallback (or comments-only / no-Apify-token path) via Python AI service
  try {
    const result = await aiService.extractYouTubeData(canonicalUrl, {
      extractTranscript: Boolean(extractTranscript),
      extractComments: Boolean(extractComments),
      maxComments: Number(maxComments) || 50
    });
    return result;
  } catch (err) {
    if (!isYouTubeRateLimitError(err)) {
      throw err;
    }

    const friendlyErr = new Error(YOUTUBE_429_FRIENDLY_MSG);
    friendlyErr.status = 429;
    friendlyErr.pythonRateLimited = true;
    throw friendlyErr;
  }
};

/**
 * Resolve transcript translation persistence fields consistently across ingestion flows.
 * Reuses pre-translated English text when provided so the batch pipeline never re-translates.
 */
export const resolveTranscriptTranslationFields = (transcriptPayload = {}, fallbackLanguageCode = 'en') => {
  const rawLang = (
    transcriptPayload?.detectedLanguage ||
    transcriptPayload?.detected_language ||
    transcriptPayload?.languageCode ||
    fallbackLanguageCode ||
    'en'
  ).toString().trim() || 'en';

  const translated = typeof transcriptPayload?.translatedText === 'string'
    ? transcriptPayload.translatedText.trim()
    : (typeof transcriptPayload?.translated_text === 'string' ? transcriptPayload.translated_text.trim() : '');

  const status = transcriptPayload?.translationStatus || transcriptPayload?.translation_status || '';

  if (status === 'translated' && translated) {
    return {
      detectedLanguage: rawLang,
      translatedText: translated,
      processingText: translated,
      translationStatus: 'translated',
    };
  }

  return {
    detectedLanguage: rawLang,
    translatedText: '',
    processingText: '',
    translationStatus: 'not_required',
  };
};

/**
 * Prepare deduplicated YouTube comment Document records for a video.
 * Shared across single-URL YouTube ingestion and YouTube Discovery ingestion.
 */
export const prepareYouTubeCommentDocs = async ({
  entityId,
  batchId,
  canonicalVideoUrl,
  videoId,
  videoTitle = 'YouTube Video',
  items = [],
  provenance = 'YouTubeComments',
  existingCanonicalSet = null
}) => {
  const validItems = (Array.isArray(items) ? items : []).filter((c) => {
    if (!c || c.selected === false) return false;
    return typeof c.text === 'string' && c.text.trim().length > 0;
  });

  if (validItems.length === 0) {
    return { commentDocs: [], commentsSkipped: 0 };
  }

  const candidateCanonicalUrls = validItems.map(
    (c) => `${canonicalVideoUrl}#comment_${c.id || c.cid || computeHash(c.text.trim())}`
  );

  let dedupSet = existingCanonicalSet;
  if (!dedupSet) {
    const existingCommentDocs = await Document.find({
      entityId,
      canonicalUrl: { $in: candidateCanonicalUrls }
    }).select('canonicalUrl').lean();
    dedupSet = new Set(existingCommentDocs.map((d) => d.canonicalUrl));
  }

  const commentDocs = [];
  let commentsSkipped = 0;

  for (const comment of validItems) {
    const commentText = comment.text.trim();
    const commentId = comment.id || comment.cid || computeHash(commentText);
    const commentCanonicalUrl = `${canonicalVideoUrl}#comment_${commentId}`;

    if (dedupSet.has(commentCanonicalUrl)) {
      commentsSkipped++;
      continue;
    }

    dedupSet.add(commentCanonicalUrl);

    const publishedRaw = comment.publishedAt || comment.published_at;
    const parsedDate = publishedRaw ? new Date(publishedRaw) : null;
    const validDate = parsedDate && !isNaN(parsedDate.getTime()) ? parsedDate : null;

    commentDocs.push({
      entityId,
      batchId,
      title: `Comment by ${comment.author || 'Viewer'} on "${videoTitle || 'YouTube Video'}"`.slice(0, 150),
      rawText: commentText,
      source: 'YouTube Comments',
      sourceType: 'social_media',
      author: (comment.author || 'Viewer').trim(),
      url: canonicalVideoUrl,
      canonicalUrl: commentCanonicalUrl,
      contentHash: computeHash(commentText),
      publicationDate: validDate,
      collectedDate: new Date(),
      processingStatus: 'not_processed',
      extractionStatus: 'success',
      metadata: {
        provenance,
        videoId,
        commentId,
        likeCount: Number(comment.likeCount ?? comment.like_count) || 0,
        parentVideoTitle: videoTitle || '',
        extractionType: 'comment'
      }
    });
  }

  return { commentDocs, commentsSkipped };
};

/**
 * Ingest extracted YouTube data (transcript, comments, or both) into MongoDB Document collection.
 * Deduplicates comments and creates ProcessingJob for AI pipeline processing.
 */
export const ingestYouTubeData = async ({
  entityId,
  videoId,
  videoUrl,
  videoTitle,
  videoAuthor,
  videoPublicationDate,
  transcript,
  comments
}) => {
  if (!entityId) {
    throw new Error('Entity ID is required for ingestion');
  }
  if (!videoId) {
    throw new Error('Video ID is required for ingestion');
  }

  const canonicalVideoUrl = videoUrl || `https://www.youtube.com/watch?v=${videoId}`;
  const batchId = `BATCH_YT_${Date.now()}`;
  const docsToInsert = [];

  // 1. Ingest Transcript document if provided and selected
  if (transcript && transcript.include && transcript.rawText && transcript.rawText.trim()) {
    const transcriptText = transcript.rawText.trim();
    const contentHash = computeHash(transcriptText.slice(0, 500));
    const transcriptCanonicalUrl = canonicalVideoUrl;

    // Check duplicate transcript for this entity
    const existingTranscript = await Document.findOne({
      entityId,
      canonicalUrl: transcriptCanonicalUrl,
      source: 'YouTube'
    }).lean();

    if (!existingTranscript) {
      const translationFields = resolveTranscriptTranslationFields(transcript, transcript.languageCode || 'en');
      docsToInsert.push({
        entityId,
        batchId,
        title: (transcript.title || videoTitle || 'YouTube Video Transcript').trim(),
        rawText: transcriptText,
        ...translationFields,
        source: 'YouTube',
        sourceType: 'YouTube Video',
        author: (transcript.author || videoAuthor || 'Unknown').trim(),
        url: canonicalVideoUrl,
        canonicalUrl: transcriptCanonicalUrl,
        contentHash,
        publicationDate: transcript.publicationDate || videoPublicationDate || null,
        collectedDate: new Date(),
        processingStatus: 'not_processed',
        extractionStatus: 'success',
        metadata: {
          provenance: 'YouTubeTranscript',
          videoId,
          extractionType: 'transcript'
        }
      });
    }
  }

  // 2. Ingest Comments documents if provided and selected
  let commentsDuplicatesSkipped = 0;

  if (comments && comments.include && Array.isArray(comments.items) && comments.items.length > 0) {
    const prepared = await prepareYouTubeCommentDocs({
      entityId,
      batchId,
      canonicalVideoUrl,
      videoId,
      videoTitle: videoTitle || 'YouTube Video',
      items: comments.items,
      provenance: 'YouTubeComments'
    });
    docsToInsert.push(...prepared.commentDocs);
    commentsDuplicatesSkipped = prepared.commentsSkipped;
  }

  if (docsToInsert.length === 0) {
    return {
      success: true,
      batchId: null,
      insertedCount: 0,
      transcriptInserted: false,
      commentsInserted: 0,
      commentsSkipped: commentsDuplicatesSkipped,
      message: commentsDuplicatesSkipped > 0
        ? `All ${commentsDuplicatesSkipped} extracted comment(s) have already been ingested into the database.`
        : 'No new documents to ingest.'
    };
  }

  let insertedDocs = [];
  try {
    insertedDocs = await Document.insertMany(docsToInsert, { ordered: false });
  } catch (err) {
    if (err.insertedDocs && Array.isArray(err.insertedDocs)) {
      insertedDocs = err.insertedDocs;
    } else {
      insertedDocs = await Document.find({ batchId });
    }
  }

  const actualSavedCount = insertedDocs.length;

  // Create corresponding ProcessingJob so the NI pipeline processes these documents
  if (actualSavedCount > 0) {
    await ProcessingJob.create({
      batchId,
      entityId,
      status: 'READY',
      totalDocuments: actualSavedCount,
      processedDocuments: 0,
      newNarrativesAdded: 0,
      existingNarrativesUpdated: 0,
      claimsExtracted: 0
    });
  }

  const transcriptSaved = insertedDocs.some(d => d.source === 'YouTube');
  const commentsSaved = insertedDocs.filter(d => d.source === 'YouTube Comments').length;

  return {
    success: true,
    batchId,
    insertedCount: actualSavedCount,
    transcriptInserted: transcriptSaved,
    commentsInserted: commentsSaved,
    commentsSkipped: commentsDuplicatesSkipped,
    message: `Successfully ingested ${actualSavedCount} YouTube document(s) into database (${transcriptSaved ? '1 transcript' : '0 transcripts'}, ${commentsSaved} comments; ${commentsDuplicatesSkipped} duplicates skipped).`,
    documents: insertedDocs
  };
};

export default {
  extractVideoId,
  extractYouTubeData,
  ingestYouTubeData
};
