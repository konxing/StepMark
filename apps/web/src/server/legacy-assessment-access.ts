type LegacyForm = { code: string; status: string; attempted: number; integrityStatus: string };

export function hasLegacyAssessmentHistory(forms: readonly LegacyForm[]): boolean {
  return forms.some((form) => form.attempted > 0 && form.integrityStatus !== "mismatch" &&
    (form.status === "in_progress" || form.status === "completed"));
}

export function mayContinueLegacyForm(forms: readonly LegacyForm[], code: string): boolean {
  const form = forms.find((item) => item.code === code);
  return hasLegacyAssessmentHistory(forms) && (form?.status === "ready" || form?.status === "in_progress");
}
