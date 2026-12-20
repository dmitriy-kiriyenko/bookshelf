/**
 * sync.ts — собирает книги из хранилищ Obsidian в контент Starlight.
 *
 * Хранилище — ТОЛЬКО ДЛЯ ЧТЕНИЯ: все записи идут через writeOut()/copyOut()/cleanOut(),
 * которые отказываются писать куда-либо, кроме папок генерации внутри проекта.
 *
 * Запуск: `node scripts/sync.ts` (Node ≥ 24 исполняет TypeScript без сборки).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

// ─── Пути проекта ───────────────────────────────────────────────────────────

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS_DIR = path.join(ROOT, 'src', 'content', 'docs');
const GEN_DIR = path.join(ROOT, 'src', 'generated');
const COVERS_DIR = path.join(ROOT, 'public', 'covers');
const OUTPUT_DIRS = [DOCS_DIR, GEN_DIR, COVERS_DIR];

const MANIFEST_NAME = '_Публикация.md';
const CHAPTER_RE = /^\d{3} .*\.md$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const COVER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif']);

// ─── Типы ───────────────────────────────────────────────────────────────────

interface ShelfConfig {
	vaults: string[];
	siteTitle: string;
}

interface Part {
	title: string;
	epigraph: string; // markdown
	shown: boolean; // уже открыла какую-то опубликованную главу
}

interface Chapter {
	file: string; // абсолютный путь
	fileName: string; // имя файла (NFC)
	slug: string;
	title: string;
	modified: string;
	body: string; // markdown, ссылки ещё не разрешены
	part?: Part;
	partStart: boolean;
}

interface Book {
	book: string;
	title: string;
	author: string;
	order: number;
	status: string;
	manifest: string;
	vault: string;
	cover?: string;
	chapters: Chapter[];
	drafts: string[];
}

interface LinkTarget {
	book: string;
	url: string;
	title: string;
}

// ─── Диагностика ────────────────────────────────────────────────────────────

const errors: string[] = [];
const warnings: string[] = [];
const err = (msg: string) => errors.push(msg);
const warn = (msg: string) => warnings.push(msg);

// ─── Защита хранилища: писать можно только в папки генерации ───────────────

let vaultRoots: string[] = [];

function isInside(child: string, parent: string): boolean {
	const r = path.relative(parent, child);
	return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

function assertWritable(target: string): void {
	const abs = path.resolve(target);
	if (!OUTPUT_DIRS.some((dir) => isInside(abs, dir))) {
		throw new Error(`Отказ в записи вне папок генерации: ${abs}`);
	}
	for (const vault of vaultRoots) {
		if (isInside(abs, vault)) throw new Error(`Отказ в записи в хранилище: ${abs}`);
	}
}

function writeOut(target: string, content: string): void {
	assertWritable(target);
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, content, 'utf8');
}

function copyOut(source: string, target: string): void {
	assertWritable(target);
	mkdirSync(path.dirname(target), { recursive: true });
	copyFileSync(source, target); // источник только читается
}

function cleanOut(dir: string): void {
	assertWritable(dir);
	rmSync(dir, { recursive: true, force: true });
}

// ─── Утилиты ────────────────────────────────────────────────────────────────

const nfc = (s: string) => s.normalize('NFC');
const rel = (file: string, vault: string) => nfc(path.relative(vault, file));
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const expandHome = (p: string) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/** Флажок из свойств: true / false (в т. ч. пусто или нет свойства) / null — непонятное значение. */
function flag(v: unknown): boolean | null {
	const s = str(v).toLowerCase();
	if (v === true || s === 'true') return true;
	if (v === false || s === '' || s === 'false') return false;
	return null;
}

function loadConfig(): ShelfConfig {
	// SHELF_CONFIG — путь к альтернативному конфигу (для проверок на тестовом хранилище).
	const file = path.resolve(ROOT, process.env.SHELF_CONFIG ?? 'shelf.config.json');
	if (!existsSync(file)) {
		throw new Error(
			`Нет ${isInside(file, ROOT) ? path.relative(ROOT, file) : file}. Скопируйте shelf.config.example.json в shelf.config.json и укажите путь к хранилищу.`,
		);
	}
	let cfg: Partial<ShelfConfig>;
	try {
		cfg = JSON.parse(readFileSync(file, 'utf8'));
	} catch (e) {
		throw new Error(`Не удалось прочитать ${file}: ${(e as Error).message}`);
	}
	if (!Array.isArray(cfg.vaults) || cfg.vaults.length === 0) {
		throw new Error('shelf.config.json: нужен непустой массив "vaults"');
	}
	return {
		vaults: cfg.vaults.map((v) => path.resolve(expandHome(String(v)))),
		siteTitle: str(cfg.siteTitle) || 'Книжная полка',
	};
}

/** Делит файл на frontmatter и тело. */
function splitFrontmatter(text: string, where: string): { data: Record<string, unknown>; body: string } {
	const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
	const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
	if (!m) return { data: {}, body: src };
	let data: unknown;
	try {
		data = parseYaml(m[1]) ?? {};
	} catch (e) {
		err(`${where}: ошибка во frontmatter — ${(e as Error).message}`);
		data = {};
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) data = {};
	return { data: data as Record<string, unknown>, body: src.slice(m[0].length) };
}

/** Время изменения файла в формате 2026-12-18T19:06 (местное время). */
function mtimeStamp(file: string): string {
	const d = statSync(file).mtime;
	const p = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Рекурсивно ищет манифесты, пропуская скрытые папки (.obsidian, .trash, …). */
function findManifests(dir: string, out: string[] = []): string[] {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (e) {
		warn(`Не удалось прочитать папку ${dir}: ${(e as Error).message}`);
		return out;
	}
	for (const entry of entries) {
		const name = nfc(entry.name);
		if (name.startsWith('.')) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) findManifests(full, out);
		else if (entry.isFile() && name === MANIFEST_NAME) out.push(full);
	}
	return out;
}

// ─── Разбор текста ──────────────────────────────────────────────────────────

interface Line {
	text: string;
	code: boolean;
}

/** Размечает строки: внутри огороженного блока кода (```/~~~) или нет. */
function tagLines(text: string): Line[] {
	const out: Line[] = [];
	let fence: RegExp | null = null;
	for (const line of text.split('\n')) {
		if (!fence) {
			const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
			if (m) fence = new RegExp(`^ {0,3}\\${m[1][0]}{${m[1].length},}\\s*$`);
			out.push({ text: line, code: Boolean(m) });
		} else {
			out.push({ text: line, code: true });
			if (fence.test(line)) fence = null;
		}
	}
	return out;
}

/** Вырезает %%комментарии%% (в т. ч. многострочные), не трогая блоки кода. */
function stripComments(text: string, where: string): string {
	const chunks: { code: boolean; text: string }[] = [];
	for (const line of tagLines(text)) {
		const last = chunks.at(-1);
		if (last && last.code === line.code) last.text += '\n' + line.text;
		else chunks.push({ ...line });
	}
	return chunks
		.map((c) => {
			if (c.code) return c.text;
			let t = c.text.replace(/%%[\s\S]*?%%/g, '');
			const open = t.indexOf('%%');
			if (open !== -1) {
				warn(`${where}: незакрытый %%комментарий — вырезан до конца фрагмента`);
				t = t.slice(0, open);
			}
			return t;
		})
		.join('\n');
}

const H1_RE = /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const H2_RE = /^##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

interface Parsed {
	h1?: string;
	epigraph: string; // markdown между `#` и первым `##`
	h2?: string;
	body: string;
}

function parseBody(raw: string, where: string): Parsed {
	const lines = tagLines(stripComments(raw, where));
	const isProse = (i: number) => !lines[i].code;
	const h1 = lines.findIndex((l, i) => isProse(i) && H1_RE.test(l.text));
	const h2 = lines.findIndex((l, i) => isProse(i) && H2_RE.test(l.text));

	const parsed: Parsed = { epigraph: '', body: '' };
	const drop = new Set<number>();
	if (h1 !== -1) {
		parsed.h1 = H1_RE.exec(lines[h1].text)![1];
		drop.add(h1);
		if (h2 !== -1 && h2 < h1) warn(`${where}: «# ${parsed.h1}» стоит после первого «##»`);
	}
	if (h2 !== -1) {
		parsed.h2 = H2_RE.exec(lines[h2].text)![1];
		drop.add(h2);
	}
	if (h1 !== -1 && h2 > h1) {
		parsed.epigraph = lines.slice(h1 + 1, h2).map((l) => l.text).join('\n').trim();
		for (let i = h1 + 1; i < h2; i++) drop.add(i);
	}

	const heads = [h1, h2].filter((i) => i !== -1);
	if (heads.length && lines.slice(0, Math.min(...heads)).some((l) => l.text.trim())) {
		warn(`${where}: текст перед заголовком — оставлен в начале главы`);
	}
	if (lines.some((l, i) => i !== h1 && isProse(i) && H1_RE.test(l.text))) {
		warn(`${where}: больше одного «#» — лишние оставлены в тексте`);
	}

	parsed.body = lines
		.filter((_, i) => !drop.has(i))
		// `---` в прозе — разрыв сцены. Пустые строки вокруг, чтобы строка над `---`
		// не превратилась в setext-заголовок.
		.map((l) => (!l.code && HR_RE.test(l.text) ? '\n* * *\n' : l.text))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	return parsed;
}

/** Вставки, вики-ссылки, локальные картинки. Только в прозе, логи не трогаем. */
function resolveLinks(text: string, book: string, where: string, index: Map<string, LinkTarget[]>): string {
	const esc = (s: string) => s.replace(/([\[\]\\])/g, '\\$1');
	return tagLines(text)
		.map((line) => {
			if (line.code) return line.text;
			return line.text
				.replace(/!\[\[([^\]]*)\]\]/g, (_, inner: string) => {
					warn(`${where}: вставка ![[${inner}]] удалена`);
					return '';
				})
				.replace(/!\[[^\]]*\]\((?!https?:)([^)]*)\)/g, (_, src: string) => {
					warn(`${where}: локальная картинка ${src} удалена`);
					return '';
				})
				.replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, rawTarget: string, rawAlias?: string) => {
					const alias = rawAlias?.trim();
					const [note, ...anchor] = rawTarget.split('#');
					const display = alias || note.trim() || anchor.join(' > ').trim();
					const key = nfc(path.basename(note.trim()).replace(/\.md$/i, '')).toLowerCase();
					const candidates = key ? (index.get(key) ?? []) : [];
					const target = candidates.find((c) => c.book === book) ?? candidates[0];
					if (!target) return display;
					if (candidates.length > 1 && !candidates.some((c) => c.book === book)) {
						warn(`${where}: [[${rawTarget}]] неоднозначна, выбрана ${target.url}`);
					}
					return `[${esc(alias || target.title)}](${target.url})`;
				});
		})
		.join('\n');
}

/** Индекс `]`, закрывающей `[` в позиции open (с учётом вложенных скобок и `\`), или -1. */
function closingBracket(s: string, open: number): number {
	let depth = 0;
	for (let i = open; i < s.length; i++) {
		if (s[i] === '\\') i++;
		else if (s[i] === '[') depth++;
		else if (s[i] === ']' && --depth === 0) return i;
	}
	return -1;
}

/** Курсив `*…*` / `_…_` в самом конце строки — триггер сноски. */
const TRAILING_EM_RE = [/(^|[^*\\])\*([^*\s](?:[^*]*[^*\s])?)\*$/, /(^|[^\p{L}\p{N}_\\])_([^_\s](?:[^_]*[^_\s])?)_$/u];

/**
 * Инлайновые сноски `^[текст]` → всплывающие пояснения (стили — book.css, «Инлайновые сноски»).
 * Курсив прямо перед сноской становится триггером, иначе после слова ставится значок °.
 * Markdown внутри (курсив в пояснении) остаётся markdown — его разберёт Astro.
 * Только в прозе: блоки кода и `код` не трогаем, `\^[` — буквальный текст.
 */
function renderGlosses(text: string, where: string): string {
	return tagLines(text)
		.map((line) => (line.code || !line.text.includes('^[') ? line.text : glossLine(line.text, where)))
		.join('\n');
}

function glossLine(line: string, where: string): string {
	let out = '';
	let i = 0;
	while (i < line.length) {
		const ch = line[i];
		if (ch === '\\') {
			out += line.slice(i, i + 2);
			i += 2;
		} else if (ch === '`') {
			// Код в строке: ищем закрывающую серию обратных кавычек той же длины.
			const run = /^`+/.exec(line.slice(i))![0];
			const close = new RegExp(`(?<!\`)${run}(?!\`)`, 'g');
			close.lastIndex = i + run.length;
			const m = close.exec(line);
			const end = m ? m.index + run.length : i + run.length;
			out += line.slice(i, end);
			i = end;
		} else if (ch === '^' && line[i + 1] === '[') {
			const end = closingBracket(line, i + 1);
			const snippet = line.slice(i, i + 30);
			if (end === -1) {
				warn(`${where}: незакрытая сноска «${snippet}…» — оставлена как есть (перенос строки внутри сноски нельзя)`);
				out += line.slice(i);
				break;
			}
			const note = line.slice(i + 2, end).trim();
			i = end + 1;
			if (!note) {
				warn(`${where}: пустая сноска ^[] удалена`);
				continue;
			}
			if (note.includes('^[')) warn(`${where}: сноска внутри сноски «${snippet}…»`);
			if (note.includes('[[')) warn(`${where}: [[ссылка]] внутри сноски «${snippet}…»`);

			let trigger = '<span class="gloss-mark" aria-hidden="true">°</span>';
			for (const re of TRAILING_EM_RE) {
				const em = re.exec(out);
				if (!em) continue;
				out = out.slice(0, em.index + em[1].length);
				trigger = `<em>${em[2]}</em>`;
				break;
			}
			out += `<span class="gloss" tabindex="0">${trigger}<span class="gloss-note" role="note">${note}</span></span>`;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}


// ─── Чтение книги ───────────────────────────────────────────────────────────

function readBook(manifest: string, vault: string): Book | null {
	const where = rel(manifest, vault);
	const bookDir = path.dirname(manifest);
	const { data } = splitFrontmatter(readFileSync(manifest, 'utf8'), where);
	const book = str(data.book);
	const title = str(data.title);
	const textDir = str(data.text);

	let ok = true;
	if (!SLUG_RE.test(book)) {
		err(`${where}: "book" — латиница в нижнем регистре (a-z, 0-9, -), сейчас: "${book}"`);
		ok = false;
	}
	if (!title) {
		err(`${where}: не задан "title"`);
		ok = false;
	}
	if (!textDir) {
		err(`${where}: не задан "text" (папка с главами)`);
		ok = false;
	}
	if (!ok) return null;

	const dir = path.resolve(bookDir, textDir);
	if (!isInside(dir, bookDir)) {
		err(`${where}: "text" должен указывать внутрь папки книги`);
		return null;
	}
	if (!existsSync(dir) || !statSync(dir).isDirectory()) {
		err(`${where}: папка с главами не найдена: ${textDir}`);
		return null;
	}

	const order = typeof data.order === 'number' ? data.order : Number.parseFloat(str(data.order));
	const result: Book = {
		book,
		title,
		author: str(data.author),
		order: Number.isFinite(order) ? order : 999,
		status: str(data.status),
		manifest,
		vault,
		chapters: [],
		drafts: [],
	};

	const cover = str(data.cover);
	if (cover) {
		const coverPath = path.resolve(bookDir, cover);
		if (!isInside(coverPath, bookDir)) warn(`${where}: обложка должна лежать в папке книги`);
		else if (!COVER_EXTS.has(path.extname(coverPath).toLowerCase())) {
			warn(`${where}: обложка должна быть ${[...COVER_EXTS].join(', ')}`);
		} else if (!existsSync(coverPath)) warn(`${where}: обложка не найдена: ${cover}`);
		else result.cover = coverPath;
	}

	const files = readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile() && CHAPTER_RE.test(nfc(e.name)))
		.map((e) => ({ name: nfc(e.name), full: path.join(dir, e.name) }))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

	let part: Part | undefined;
	const slugs = new Map<string, string>();

	for (const file of files) {
		const fwhere = rel(file.full, vault);
		const { data: fm, body } = splitFrontmatter(readFileSync(file.full, 'utf8'), fwhere);
		const parsed = parseBody(body, fwhere);

		// `#` учитывается даже в черновике: он открывает часть.
		if (parsed.h1) part = { title: parsed.h1, epigraph: parsed.epigraph, shown: false };

		// Белый список: публикуется только глава с `publish: true` (чекбокс в Obsidian).
		// Без него глава — черновик. Других флагов нет.
		const publish = flag(fm.publish);
		if (publish === null) warn(`${fwhere}: непонятное значение publish: "${str(fm.publish)}" — глава не публикуется (нужно true)`);
		// `draft` — остаток старого соглашения. Не учитывается, но если стоит `draft: true`,
		// глава на всякий случай не публикуется: противоречивые отметки решаются в пользу черновика.
		if ('draft' in fm) {
			warn(`${fwhere}: свойство draft устарело — удалите его; публикацией управляет только publish`);
		}
		if (publish !== true || flag(fm.draft) === true) {
			result.drafts.push(file.name);
			continue;
		}

		const slug = str(fm.slug) || file.name.slice(0, 3);
		if (!SLUG_RE.test(slug)) {
			err(`${fwhere}: недопустимый slug "${slug}" (a-z, 0-9, -)`);
			continue;
		}
		const clash = slugs.get(slug);
		if (clash) {
			err(`${fwhere}: адрес /${book}/${slug}/ уже занят файлом «${clash}»`);
			continue;
		}
		slugs.set(slug, file.name);

		let chTitle = str(fm.title) || parsed.h2 || '';
		if (!chTitle) {
			chTitle = file.name.replace(/^\d{3} /, '').replace(/\.md$/, '');
			warn(`${fwhere}: нет заголовка «##» — взято имя файла «${chTitle}»`);
		}

		let modified = str(fm.modified);
		if (!/^\d{4}-\d{2}-\d{2}/.test(modified)) {
			modified = mtimeStamp(file.full);
			warn(`${fwhere}: нет "modified" — взято время файла ${modified}`);
		}

		const partStart = Boolean(part && !part.shown);
		if (part) part.shown = true;
		result.chapters.push({ file: file.full, fileName: file.name, slug, title: chTitle, modified, body: parsed.body, part, partStart });
	}

	if (result.chapters.length === 0) warn(`${where}: нет ни одной опубликованной главы`);
	return result;
}


// ─── Генерация ──────────────────────────────────────────────────────────────

type SidebarLink = { label: string; link: string };
type SidebarGroup = { label: string; collapsed?: boolean; badge?: string; items: (SidebarLink | SidebarGroup)[] };

const chapterUrl = (book: string, slug: string) => `/${book}/${slug}/`;

function main(): void {
	const config = loadConfig();
	vaultRoots = config.vaults;

	for (const vault of config.vaults) {
		if (!existsSync(vault)) err(`Хранилище не найдено: ${vault}`);
		else if (isInside(ROOT, vault) || isInside(vault, ROOT)) {
			err(`Проект и хранилище не должны быть вложены друг в друга: ${vault}`);
		}
	}
	if (errors.length) return finish([]);

	// Проход 1: собрать все книги и главы (нужно для [[ссылок]] между главами).
	const books: Book[] = [];
	const seen = new Map<string, string>();
	for (const vault of config.vaults) {
		for (const manifest of findManifests(vault).sort()) {
			const book = readBook(manifest, vault);
			if (!book) continue;
			const prev = seen.get(book.book);
			if (prev) {
				err(`${rel(manifest, vault)}: book "${book.book}" уже занят книгой из ${prev}`);
				continue;
			}
			seen.set(book.book, rel(manifest, vault));
			books.push(book);
		}
	}
	books.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'ru'));
	if (books.length && books.every((b) => b.chapters.length === 0)) {
		err('Ни одной главы с publish: true — сборка остановлена, чтобы не выложить пустой сайт');
	}
	if (errors.length) return finish(books);

	const index = new Map<string, LinkTarget[]>();
	for (const b of books) {
		for (const ch of b.chapters) {
			const key = ch.fileName.replace(/\.md$/, '').toLowerCase();
			index.set(key, [...(index.get(key) ?? []), { book: b.book, url: chapterUrl(b.book, ch.slug), title: ch.title }]);
		}
	}

	// Проход 2: запись. Ошибок нет — очищаем только свои папки генерации.
	for (const dir of OUTPUT_DIRS) cleanOut(dir);

	const sidebar: SidebarGroup[] = [];
	const shelf: unknown[] = [];

	for (const b of books) {
		const group: SidebarGroup = { label: b.title, collapsed: true, items: [] };
		if (b.status) group.badge = b.status;
		let partGroup: SidebarGroup | null = null;

		b.chapters.forEach((ch, i) => {
			const where = rel(ch.file, b.vault);
			const body = resolveLinks(renderGlosses(ch.body, where), b.book, where, index);
			const fm: Record<string, unknown> = { title: ch.title, book: b.book, bookTitle: b.title, modified: ch.modified };
			if (ch.part) fm.part = ch.part.title;
			if (ch.partStart) fm.partStart = true;
			if (ch.partStart && ch.part?.epigraph) {
				const md = resolveLinks(renderGlosses(ch.part.epigraph, where), b.book, where, index);
				fm.epigraph = String(marked.parse(md, { async: false })).trim();
			}
			if (i === 0) fm.prev = false;
			if (i === b.chapters.length - 1) fm.next = false;

			writeOut(path.join(DOCS_DIR, b.book, `${ch.slug}.md`), `---\n${stringifyYaml(fm)}---\n\n${body}\n`);

			const link: SidebarLink = { label: ch.title, link: chapterUrl(b.book, ch.slug) };
			if (!ch.part) {
				group.items.push(link);
				partGroup = null;
			} else {
				if (!partGroup || ch.partStart) {
					partGroup = { label: ch.part.title, items: [] };
					group.items.push(partGroup);
				}
				partGroup.items.push(link);
			}
		});

		let coverUrl: string | null = null;
		if (b.cover) {
			const name = `${b.book}${path.extname(b.cover).toLowerCase()}`;
			copyOut(b.cover, path.join(COVERS_DIR, name));
			coverUrl = `/covers/${name}`;
		}

		if (b.chapters.length) sidebar.push(group);
		shelf.push({
			book: b.book,
			title: b.title,
			author: b.author,
			status: b.status,
			chapters: b.chapters.length,
			modified: b.chapters.map((c) => c.modified).sort().at(-1) ?? null,
			firstLink: b.chapters[0] ? chapterUrl(b.book, b.chapters[0].slug) : null,
			cover: coverUrl,
		});
	}

	const json = (v: unknown) => JSON.stringify(v, null, '\t') + '\n';
	writeOut(path.join(GEN_DIR, 'sidebar.json'), json(sidebar));
	writeOut(path.join(GEN_DIR, 'books.json'), json(shelf));
	writeOut(path.join(GEN_DIR, 'site.json'), json({ siteTitle: config.siteTitle }));

	finish(books);
}

// ─── Сводка ─────────────────────────────────────────────────────────────────

function finish(books: Book[]): void {
	const out: string[] = [''];
	for (const b of books) {
		out.push(`📖 ${b.book} — «${b.title}»${b.status ? ` [${b.status}]` : ''}  ← ${rel(b.manifest, b.vault)}`);
		let lastPart: Part | undefined;
		for (const ch of b.chapters) {
			if (ch.part && ch.part !== lastPart) out.push(`   ${ch.part.title}${ch.part.epigraph ? '  (+ эпиграф)' : ''}`);
			lastPart = ch.part;
			const indent = ch.part ? '     ' : '   ';
			out.push(`${indent}${chapterUrl(b.book, ch.slug).padEnd(18)} ← ${ch.fileName.padEnd(22)} «${ch.title}»  ${ch.modified}`);
		}
		if (b.drafts.length) out.push(`   черновики (нет publish: true): ${b.drafts.join(', ')}`);
		if (b.cover) out.push(`   обложка: ${rel(b.cover, b.vault)}`);
		out.push('');
	}
	const chapters = books.reduce((n, b) => n + b.chapters.length, 0);
	const drafts = books.reduce((n, b) => n + b.drafts.length, 0);
	out.push(
		`Итого: книг ${books.length}, глав ${chapters}, черновиков пропущено ${drafts}, ` +
			`предупреждений ${warnings.length}, ошибок ${errors.length}`,
	);
	for (const w of warnings) out.push(`  ⚠ ${w}`);
	for (const e of errors) out.push(`  ✖ ${e}`);
	console.log(out.join('\n'));
	if (errors.length) {
		console.error('\nСборка остановлена: исправьте ошибки выше. Сгенерированные файлы не тронуты.');
		process.exitCode = 1;
	}
}

try {
	main();
} catch (e) {
	console.error(`✖ ${(e as Error).message}`);
	process.exitCode = 1;
}

