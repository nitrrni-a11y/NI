import uuid
import numpy as np
from typing import List

from app.pipeline.schemas import EnrichedClaim, ClaimGroup
from app.pipeline.eval_logger import log_eval_metric

def group_claims(claims: List[EnrichedClaim], distance_threshold: float = 0.76) -> List[ClaimGroup]:
    if not claims:
        return []

    if len(claims) == 1:
        group_id = f"GRP_{uuid.uuid4().hex[:8]}"
        return [ClaimGroup(
            group_id=group_id,
            claim_ids=[claims[0].claim_id],
            claim_texts=[claims[0].text]
        )]

    valid_claims = [c for c in claims if c.embedding and len(c.embedding) > 0]
    
    if not valid_claims:
        return []

    from sklearn.cluster import AgglomerativeClustering
    embeddings = np.array([c.embedding for c in valid_claims])

    clustering = AgglomerativeClustering(
        n_clusters=None,
        metric="cosine",
        linkage="average",
        distance_threshold=distance_threshold
    )

    labels = clustering.fit_predict(embeddings)
    unique_labels = set(labels)
    n_clusters_found = len(unique_labels)

    # Compute clustering evaluation metrics when valid for silhouette calculation
    if len(valid_claims) >= 3 and 2 <= n_clusters_found < len(valid_claims):
        try:
            from sklearn.metrics import silhouette_score, davies_bouldin_score
            sil = float(silhouette_score(embeddings, labels, metric="cosine"))
            db = float(davies_bouldin_score(embeddings, labels))
            log_eval_metric("CLUSTERING_QUALITY", {
                "num_claims": len(valid_claims),
                "num_clusters": n_clusters_found,
                "silhouette_score": round(sil, 4),
                "davies_bouldin_score": round(db, 4),
                "metric": "cosine",
                "linkage": "average",
                "distance_threshold": distance_threshold
            })
        except Exception as eval_err:
            log_eval_metric("CLUSTERING_SUMMARY", {
                "num_claims": len(valid_claims),
                "num_clusters": n_clusters_found,
                "distance_threshold": distance_threshold,
                "note": f"Clustering metric computation error: {eval_err}"
            })
    else:
        log_eval_metric("CLUSTERING_SUMMARY", {
            "num_claims": len(valid_claims),
            "num_clusters": n_clusters_found,
            "distance_threshold": distance_threshold
        })

    clusters = {}
    for i, label in enumerate(labels):
        if label not in clusters:
            clusters[label] = {
                "claim_ids": [],
                "claim_texts": []
            }
        clusters[label]["claim_ids"].append(valid_claims[i].claim_id)
        clusters[label]["claim_texts"].append(valid_claims[i].text)

    groups = []
    for label, data in clusters.items():
        group_id = f"GRP_{str(label).zfill(3)}_{uuid.uuid4().hex[:4]}"
        groups.append(ClaimGroup(
            group_id=group_id,
            claim_ids=data["claim_ids"],
            claim_texts=data["claim_texts"]
        ))

    return groups
