// @ts-check
import { readFileSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { satteri } from '@astrojs/markdown-satteri';

/** Файлы генерирует scripts/sync.ts (npm run sync). */
const readGenerated = (name) => {
	try {
		return JSON.parse(readFileSync(new URL(`./src/generated/${name}`, import.meta.url), 'utf8'));
	} catch {
		throw new Error(`Нет src/generated/${name} — сначала запустите \`npm run sync\` (или \`npm run dev\`).`);
	}
};
const sidebar = readGenerated('sidebar.json');
const { siteTitle } = readGenerated('site.json');

export default defineConfig({
	markdown: {
		// Типографика уже в тексте — «умные кавычки» и прочие автозамены не нужны.
		processor: satteri({ features: { smartPunctuation: false } }),
	},
	integrations: [
		starlight({
			title: siteTitle,
			locales: { root: { label: 'Русский', lang: 'ru' } },
			sidebar,
			tableOfContents: false,
			pagination: true,
			head: [{ tag: 'meta', attrs: { name: 'robots', content: 'noindex, nofollow' } }],
			customCss: ['./src/styles/book.css'],
			// Логи персонажа-нейросети: перенос с сохранением отступа, без рамки,
			// заголовка, кнопки копирования и подсветки синтаксиса.
			expressiveCode: {
				shiki: false,
				frames: false,
				textMarkers: false,
				defaultProps: { wrap: true, preserveIndent: true, hangingIndent: 2 },
				styleOverrides: {
					borderWidth: '0px',
					borderRadius: '0.25rem',
					codeFontFamily: 'var(--__sl-font-mono)',
					codeFontSize: 'var(--book-code)',
					codeLineHeight: '1.5',
					codePaddingInline: 'var(--book-code-pad)',
					codePaddingBlock: '0.75rem',
				},
			},
			components: {
				PageTitle: './src/components/PageTitle.astro',
			},
		}),
	],
});
