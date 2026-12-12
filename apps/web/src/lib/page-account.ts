// A page can outlive its sign-in cookie when another tab switches accounts.
// This header can reject a mismatch. It never selects the authenticated user.
export const pageAccountHeader = "X-StepMark-Page-User";
export function pageAccountHeaders(userId: string) {
  return { [pageAccountHeader]: userId };
}
