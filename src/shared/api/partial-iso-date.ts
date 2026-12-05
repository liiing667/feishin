const PARTIAL_ISO = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const FULL_ISO_TIMESTAMP =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/;

const isLeapYear = (year: number): boolean => {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
};

const daysInMonth = (year: number, month: number): number => {
    if (month === 2) {
        return isLeapYear(year) ? 29 : 28;
    }

    return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

const isValidPartialDate = (year: number, month?: number, day?: number): boolean => {
    if (month === undefined) {
        return true;
    }

    if (month < 1 || month > 12) {
        return false;
    }

    if (day === undefined) {
        return true;
    }

    return day >= 1 && day <= daysInMonth(year, month);
};

export const coerceYear = (value: null | number | undefined): null | number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }

    return value;
};

// Parses `YYYY`, `YYYY-MM`, or `YYYY-MM-DD`. Returns the trimmed string as `date` when valid.
export const parsePartialIsoDate = (
    input: null | string | undefined,
): { date: null | string; year: number } => {
    if (input == null || typeof input !== 'string') {
        return { date: null, year: 0 };
    }

    const s = input.trim();
    const match = PARTIAL_ISO.exec(s);
    if (!match) {
        return { date: null, year: 0 };
    }

    const year = Number.parseInt(match[1], 10);
    const month = match[2] === undefined ? undefined : Number.parseInt(match[2], 10);
    const day = match[3] === undefined ? undefined : Number.parseInt(match[3], 10);

    if (!Number.isFinite(year) || !isValidPartialDate(year, month, day)) {
        return { date: null, year: 0 };
    }

    return { date: s, year };
};

// Like `parsePartialIsoDate`, but accepts a full ISO timestamp and keeps its validated `YYYY-MM-DD` prefix.
export const parsePartialIsoDateFromApi = (
    input: null | string | undefined,
): { date: null | string; year: number } => {
    const direct = parsePartialIsoDate(input);
    if (direct.date) {
        return direct;
    }

    if (input == null || typeof input !== 'string') {
        return { date: null, year: 0 };
    }

    const match = FULL_ISO_TIMESTAMP.exec(input.trim());
    if (!match) {
        return { date: null, year: 0 };
    }

    const hour = Number.parseInt(match[2], 10);
    const minute = Number.parseInt(match[3], 10);
    const second = match[4] === undefined ? 0 : Number.parseInt(match[4], 10);
    if (hour > 23 || minute > 59 || second > 59) {
        return { date: null, year: 0 };
    }

    const datePart = parsePartialIsoDate(match[1]);
    if (datePart.date) {
        return datePart;
    }

    return { date: null, year: 0 };
};
