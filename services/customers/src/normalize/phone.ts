/**
 * Phone numbers in E.164. Ten-digit numbers (or 11 starting with 1) are US /
 * NANP; a number written with a leading + keeps its country code. Extensions
 * are dropped. Null for anything that can't be a dialable number.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim().replace(/\s*(?:ext\.?|extension|x|#)\s*\d{1,6}\s*$/i, "");
  const international = s.startsWith("+") || /^00[1-9]/.test(s);
  let digits = s.replace(/\D/g, "");
  if (/^00[1-9]/.test(s)) digits = digits.slice(2);
  if (international && digits.startsWith("0")) return null; // no country code starts with 0
  if (international && !digits.startsWith("1")) {
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  }
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  // NANP: area code and exchange can't start with 0 or 1.
  if (/^[01]/.test(digits) || /^[01]/.test(digits.slice(3))) return null;
  // Repeated filler such as 000-000-0000 or 999-999-9999 is caught above or here.
  if (/^(\d)\1{9}$/.test(digits)) return null;
  return `+1${digits}`;
}
