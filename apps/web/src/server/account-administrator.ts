import { normalizedEmail, type Principal } from "./security";

export function isAccountAdministrator(principal: Principal): boolean {
  const email = normalizedEmail(process.env.STEPMARK_ADMIN_EMAIL ?? "");
  return email !== "" && principal.kind === "WEB" && principal.email === email;
}
