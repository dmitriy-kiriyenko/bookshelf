const MONTHS = [
	'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
	'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

/**
 * «2026-12-18T19:06» → «18 декабря» (год добавляется, если он не текущий).
 * Разбираем вручную: строка — местное время автора, без пояса.
 */
export function formatModified(value: string | null | undefined, now = new Date()): string | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? '');
	if (!m) return null;
	const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
	if (month < 1 || month > 12) return null;
	const base = `${day} ${MONTHS[month - 1]}`;
	return year === now.getFullYear() ? base : `${base} ${year}`;
}
