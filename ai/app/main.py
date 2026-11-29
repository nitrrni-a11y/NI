import csv
import io
import traceback

from fastapi import FastAPI, HTTPException, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware

from app.pipeline.schemas import (
    RawDocument,
    ProcessDocumentResponse,
    BatchRequest,
    ProcessBatchResponse,
    ProcessCSVResponse,
    YouTubeExtractRequest,
    YouTubeExtractResponse,
    TranslateTextRequest,
    TranslateTextResponse,
    CancelBatchRequest,
    LinkedInClassifyRequest,
    LinkedInClassifyResponse,
)

from app.pipeline.pipeline import (
    process_document,
    process_batch,
)
from app.pipeline.cancellation import (
    cancellation_manager,
    BatchCancelledException,
)


app = FastAPI(
    title="Narrative Intelligence AI Processing",
    description="AI and NLP Processing Layer for Narrative Intelligence",
    version="2.0.0"
)


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ============================================================
# HEALTH CHECK
# ============================================================

@app.get("/health")
def health_check():
    return {"status": "ok"}



# ============================================================
# DOCUMENT PIPELINE
# ============================================================

@app.post(
    "/process/document",
    response_model=ProcessDocumentResponse
)
def process_document_endpoint(request: RawDocument):

    try:
        result = process_document(request)
        return result

    except Exception as e:
        traceback.print_exc()
        raise HTTPException(
            status_code=500,
            detail=str(e)
        )


# ============================================================
# COMPLETE BATCH PIPELINE
# ============================================================

@app.post(
    "/process/batch",
    response_model=ProcessBatchResponse
)
def process_batch_endpoint(request: BatchRequest):

    if not request.documents:
        raise HTTPException(
            status_code=400,
            detail="No documents provided in batch."
        )

    run_id = request.run_id

    try:
        if run_id:
            cancellation_manager.start_run(run_id)

        result = process_batch(request)
        return result

    except BatchCancelledException as bce:
        print(f"[API] Batch run {run_id} was successfully cancelled: {bce}")
        return ProcessBatchResponse(
            documents_processed=0,
            claims_extracted=0,
            groups_identified=0,
            narratives=[],
            processed_documents=[],
            status="cancelled",
            message=str(bce)
        )

    except Exception as e:
        traceback.print_exc()
        raise HTTPException(
            status_code=500,
            detail=str(e)
        )

    finally:
        if run_id:
            cancellation_manager.finish_run(run_id)


# ============================================================
# CANCELLATION ENDPOINT
# ============================================================

@app.post("/process/cancel")
def cancel_batch_endpoint(request: CancelBatchRequest):
    """
    Signals the AI service to halt processing for a given run ID as soon as possible.
    """
    run_id = request.run_id
    if not run_id:
        return {"status": "ignored", "message": "No run_id provided"}

    cancellation_manager.cancel_run(run_id)
    return {
        "status": "ok",
        "run_id": run_id,
        "message": f"Run {run_id} marked as cancelled"
    }


# ============================================================
# CSV UPLOAD
# ============================================================

@app.post(
    "/process/csv",
    response_model=ProcessCSVResponse
)
async def process_csv_endpoint(
    file: UploadFile = File(...)
):

    if not file.filename or not file.filename.lower().endswith(".csv"):
        raise HTTPException(
            status_code=400,
            detail="Invalid file type. Please upload a .csv file."
        )

    try:
        content = await file.read()

        try:
            text_content = content.decode("utf-8")
        except UnicodeDecodeError:
            raise HTTPException(
                status_code=400,
                detail="CSV file must be UTF-8 encoded."
            )

        reader = csv.DictReader(
            io.StringIO(text_content)
        )

        if reader.fieldnames is None:
            raise HTTPException(
                status_code=400,
                detail="CSV is empty or missing headers."
            )

        # Clean column names
        reader.fieldnames = [
            str(field).strip().lower().lstrip('\ufeff')
            for field in reader.fieldnames
        ]

        # Find a text column
        text_col = next(
            (
                col
                for col in [
                    "raw_text",
                    "text",
                    "review",
                    "content"
                ]
                if col in reader.fieldnames
            ),
            None
        )

        if not text_col:
            raise HTTPException(
                status_code=400,
                detail=(
                    "CSV must contain a text column "
                    "(e.g. raw_text). "
                    f"Found headers: {reader.fieldnames}"
                )
            )

        documents = []

        for i, row in enumerate(reader):

            text_value = row.get(text_col)

            if (
                not text_value
                or not str(text_value).strip()
            ):
                raise HTTPException(
                    status_code=400,
                    detail=f"Row {i + 1} is missing text content."
                )

            doc_id = f"DOC_{i + 1:03d}"

            document = RawDocument(
                document_id=doc_id,
                text=str(text_value).strip(),

                source=(
                    row.get("source")
                    if row.get("source")
                    else "Unknown"
                ),

                source_type=(
                    row.get("source_type")
                    if row.get("source_type")
                    else "Unknown"
                ),

                author=(
                    row.get("author")
                    if row.get("author")
                    else "Unknown"
                ),

                published_at=(
                    row.get("published_date")
                    or row.get("published_at")
                    or None
                ),

                collected_at=(
                    row.get("collected_at")
                    or row.get("timestamp")
                    or None
                ),
            )

            documents.append(document)

        if not documents:
            raise HTTPException(
                status_code=400,
                detail="CSV is empty."
            )

        return ProcessCSVResponse(
            filename=file.filename,
            total_rows=len(documents),
            documents=documents
        )

    except HTTPException:
        raise

    except Exception as e:
        traceback.print_exc()

        raise HTTPException(
            status_code=500,
            detail=str(e)
        )


# ============================================================
# YOUTUBE TRANSCRIPT EXTRACTION
# ============================================================

@app.post(
    "/extract/youtube",
    response_model=YouTubeExtractResponse
)
def extract_youtube_endpoint(request: YouTubeExtractRequest):
    """
    Extracts manual or auto-generated transcript and accessible metadata from a YouTube video URL.
    Does NOT invent missing transcripts or use Gemini.
    """
    if not request.url or not request.url.strip():
        raise HTTPException(
            status_code=400,
            detail="YouTube URL is required."
        )

    from app.pipeline.youtube_extractor import extract_youtube_content, YouTubeRateLimitError

    try:
        data = extract_youtube_content(
            request.url.strip(),
            extract_transcript=request.extract_transcript,
            extract_comments=request.extract_comments,
            max_comments=request.max_comments
        )
        return YouTubeExtractResponse(**data)
    except YouTubeRateLimitError as rle:
        raise HTTPException(
            status_code=429,
            detail=str(rle)
        )
    except ValueError as ve:
        raise HTTPException(
            status_code=400,
            detail=str(ve)
        )
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(
            status_code=500,
            detail=f"An unexpected error occurred during YouTube extraction: {e}"
        )


# ============================================================
# ON-DEMAND TEXT TRANSLATION
# ============================================================

@app.post(
    "/translate/text",
    response_model=TranslateTextResponse
)
def translate_text_endpoint(request: TranslateTextRequest):
    """
    Detects language and translates non-English text into English on demand using Gemini.
    """
    if not request.text or not request.text.strip():
        raise HTTPException(
            status_code=400,
            detail="Text is required for translation."
        )

    from app.pipeline.translation import translate_on_demand

    try:
        result = translate_on_demand(
            request.text,
            source_language=request.source_language
        )
        return TranslateTextResponse(**result)
    except ValueError as ve:
        raise HTTPException(
            status_code=400,
            detail=str(ve)
        )
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(
            status_code=500,
            detail=f"On-demand translation failed: {str(e)}"
        )


# ============================================================
# LINKEDIN OPINION CLASSIFICATION (Llama-3.1-8B SLM)
# ============================================================

@app.post(
    "/classify/linkedin-opinions",
    response_model=LinkedInClassifyResponse
)
def classify_linkedin_opinions_endpoint(request: LinkedInClassifyRequest):
    """
    Classifies discovered LinkedIn posts for direct opinions, criticisms, praise,
    or inquiries about the target organisation using the Llama-3.1-8B SLM on Groq.
    """
    if not request.organisation_name or not request.organisation_name.strip():
        raise HTTPException(
            status_code=400,
            detail="Organisation name is required for opinion classification."
        )

    if not request.posts:
        return LinkedInClassifyResponse(classified_posts=[])

    from app.pipeline.linkedin_classifier import classify_linkedin_posts, _short_groq_error_reason
    from app.pipeline.schemas import LinkedInPostClassification

    try:
        response = classify_linkedin_posts(
            organisation_name=request.organisation_name.strip(),
            aliases=request.aliases,
            posts=request.posts,
        )
        return response
    except Exception as e:
        traceback.print_exc()
        short_reason = _short_groq_error_reason(e)
        fallback_posts = [
            LinkedInPostClassification(
                id=p.id,
                classification="Uncertain",
                is_directly_about_organisation=False,
                contains_opinion=False,
                opinion_type="None",
                reason=f"{short_reason}. Marked for manual inspection.",
                requires_manual_inspection=True,
            )
            for p in request.posts
        ]
        return LinkedInClassifyResponse(classified_posts=fallback_posts)
