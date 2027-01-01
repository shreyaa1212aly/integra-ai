const EMAIL_PATTERN =
  /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+\b/gi;

const SSN_PATTERN = /(^|[^\d])(\d{3}[- ]\d{2}[- ]\d{4})(?!\d)/g;
const CARD_PATTERN = /(^|[^\d])((?:\d[ -]?){12,18}\d)(?!\d)/g;
const FORMATTED_PHONE_PATTERN =
  /(^|[^\w])((?:\+?\d{1,3}[ .-])?(?:\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}|\d{3}[ .-]\d{3}[ .-]\d{4}))(?!\d)/g;
const INTERNATIONAL_PHONE_PATTERN =
  /(^|[^\w])(\+\d(?:[ \t().-]*\d){6,14})(?!\w)/g;
const LABELED_PHONE_PATTERN =
  /\b(?:phone|mobile|telephone|tel)\s*[:=]\s*([+()\d .-]{7,24})/gi;
const BEARER_PATTERN = /\bBearer[ \t]+[^\s,;"'<>]+/gi;
const LABELED_SECRET_PATTERN =
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/_-]{8,}={0,2}["']?/gi;
const API_KEY_PATTERNS = [
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}\b/gi,
  /\bsk-[A-Za-z0-9_-]{20,}\b/gi,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gi,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gi,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bASIA[0-9A-Z]{16}\b/g,
];

const REDACTED = {
  apiKey: "[REDACTED_API_KEY]",
  bearer: "[REDACTED_BEARER_TOKEN]",
  card: "[REDACTED_CREDIT_CARD]",
  email: "[REDACTED_EMAIL]",
  phone: "[REDACTED_PHONE]",
  ssn: "[REDACTED_SSN]",
} as const;

function passesLuhn(value: string): boolean {
  const digits = value.replace(/[ -]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;

  let sum = 0;
  let shouldDouble = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function redactPhoneCandidate(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15
    ? REDACTED.phone
    : value;
}

export function redactPiiText(value: string): string {
  let redacted = value.replace(BEARER_PATTERN, REDACTED.bearer);
  redacted = redacted.replace(LABELED_SECRET_PATTERN, REDACTED.apiKey);
  for (const pattern of API_KEY_PATTERNS) {
    redacted = redacted.replace(pattern, REDACTED.apiKey);
  }

  redacted = redacted.replace(
    CARD_PATTERN,
    (_match, prefix: string, candidate: string) =>
      prefix + (passesLuhn(candidate) ? REDACTED.card : candidate)
  );
  redacted = redacted.replace(
    SSN_PATTERN,
    (_match, prefix: string) => prefix + REDACTED.ssn
  );
  redacted = redacted.replace(
    EMAIL_PATTERN,
    REDACTED.email
  );
  redacted = redacted.replace(
    INTERNATIONAL_PHONE_PATTERN,
    (_match, prefix: string, candidate: string) =>
      prefix +
      (/^\+\d{4}-\d{2}-\d{2}$/.test(candidate)
        ? candidate
        : redactPhoneCandidate(candidate))
  );
  redacted = redacted.replace(
    FORMATTED_PHONE_PATTERN,
    (_match, prefix: string, candidate: string) =>
      prefix + redactPhoneCandidate(candidate)
  );
  redacted = redacted.replace(
    LABELED_PHONE_PATTERN,
    (_match, candidate: string) =>
      `phone: ${redactPhoneCandidate(candidate.trim())}`
  );
  return redacted;
}

export function redactPiiValue<T>(value: T): T {
  if (typeof value === "string") {
    return redactPiiText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactPiiValue(entry)) as T;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    const redacted = Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        redactPiiValue(entry),
      ])
    );
    return redacted as T;
  }
  return value;
}

export function isPiiRedactionEnabled(
  preference?: { enabled: boolean } | null
): boolean {
  return preference?.enabled === true;
}
