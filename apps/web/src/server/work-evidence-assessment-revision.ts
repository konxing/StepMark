/** Metadata edits advance the edit revision without replacing the assessment material. */
export function workEvidenceAssessmentRevision(source: { revision: number; assessmentRevision?: number | null }) {
  return source.assessmentRevision ?? source.revision;
}
