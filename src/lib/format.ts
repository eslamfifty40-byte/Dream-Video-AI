// Owner rule: every number in the app renders with Western digits (0-9),
// never Arabic-Indic digits (٠١٢٣). Plain JS numbers already stringify with
// Latin digits; the risk is locale formatting — 'ar-EG' defaults to the
// 'arab' numbering system. The 'u-nu-latn' Unicode extension keeps Arabic
// month/weekday names while forcing Latin digits, so dates stay Arabic in
// words but Western in numbers.
const AR_LATN = 'ar-EG-u-nu-latn';

export function fmtDateTime(value: string | number | Date): string {
  return new Date(value).toLocaleString(AR_LATN);
}

export function fmtDate(value: string | number | Date): string {
  return new Date(value).toLocaleDateString(AR_LATN);
}

export function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

// Convert any Arabic-Indic digits (٠-٩ U+0660–U+0669, ۰-۹ U+06F0–U+06F9)
// inside a string to Western 0-9. Arabic text is left untouched.
export function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return String(code - (code >= 0x6f0 ? 0x6f0 : 0x660));
  });
}
