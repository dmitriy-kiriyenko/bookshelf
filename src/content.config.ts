import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

export const collections = {
	docs: defineCollection({
		loader: docsLoader(),
		schema: docsSchema({
			extend: z.object({
				book: z.string().optional(),
				bookTitle: z.string().optional(),
				part: z.string().optional(),
				partStart: z.boolean().optional(),
				/** HTML эпиграфа части (рендерит sync.ts). */
				epigraph: z.string().optional(),
				/** Формат 2026-12-18T19:06 — строкой, без часовых поясов. */
				modified: z.string().optional(),
			}),
		}),
	}),
};
