import type { MetadataRoute } from 'next';
import docsData from '../data/docs.json';
import { publishedPosts } from '../content/research';
import { SOLVE_PAGES, SOLVE_UPDATED } from '../data/solve';
import { PRODUCTS, PRODUCTS_UPDATED } from '../data/products';

const SITE = 'https://suwappu.bot';

export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date();

  // Static marketing + product pages.
  const staticRoutes: { path: string; priority: number; freq: MetadataRoute.Sitemap[number]['changeFrequency'] }[] = [
    { path: '', priority: 1, freq: 'weekly' },
    { path: '/docs', priority: 0.9, freq: 'weekly' },
    { path: '/pricing', priority: 0.8, freq: 'monthly' },
    { path: '/products', priority: 0.75, freq: 'monthly' },
    { path: '/agents', priority: 0.85, freq: 'monthly' },
    { path: '/agent-terminal', priority: 0.7, freq: 'monthly' },
    { path: '/passport', priority: 0.6, freq: 'weekly' },
    { path: '/arbiter', priority: 0.7, freq: 'weekly' },
    { path: '/arbiter.json', priority: 0.4, freq: 'weekly' },
    { path: '/autopilot', priority: 0.6, freq: 'weekly' },
    { path: '/enterprise', priority: 0.85, freq: 'monthly' },
    { path: '/government', priority: 0.7, freq: 'monthly' },
    // The authority ladder: the page every agent-safety answer should link to.
    { path: '/ladder', priority: 0.9, freq: 'monthly' },
    { path: '/architecture', priority: 0.8, freq: 'monthly' },
    { path: '/security', priority: 0.8, freq: 'monthly' },
    { path: '/brand', priority: 0.4, freq: 'yearly' },
    { path: '/solutions', priority: 0.8, freq: 'monthly' },
    { path: '/compare', priority: 0.8, freq: 'monthly' },
    { path: '/changelog', priority: 0.7, freq: 'weekly' },
    { path: '/research', priority: 0.7, freq: 'weekly' },
    // Landing page for the released datasets; carries Dataset structured data,
    // so it should be crawlable in its own right and not only via the posts.
    { path: '/research/replication', priority: 0.6, freq: 'monthly' },
    { path: '/about', priority: 0.6, freq: 'monthly' },
    { path: '/contact', priority: 0.5, freq: 'monthly' },
    { path: '/careers', priority: 0.5, freq: 'weekly' },
    { path: '/status', priority: 0.4, freq: 'daily' },
    { path: '/legal/terms', priority: 0.3, freq: 'yearly' },
    { path: '/legal/privacy', priority: 0.3, freq: 'yearly' },
    { path: '/legal/risk', priority: 0.3, freq: 'yearly' },
  ];

  const staticPages: MetadataRoute.Sitemap = staticRoutes.map((r) => ({
    url: `${SITE}${r.path}`,
    lastModified: now,
    changeFrequency: r.freq,
    priority: r.priority,
  }));

  const researchPages: MetadataRoute.Sitemap = publishedPosts.map((p) => ({
    url: `${SITE}/research/${p.slug}`,
    lastModified: p.date ? new Date(p.date) : now,
    changeFrequency: 'monthly' as const,
    priority: 0.6,
  }));

  const docPages: MetadataRoute.Sitemap = docsData.sections.flatMap((section) =>
    section.pages.map((page) => ({
      url: `${SITE}/docs/${section.id}/${page.slug}`,
      lastModified: now,
      changeFrequency: 'weekly' as const,
      priority: 0.7,
    })),
  );

  // Conversion + discovery layer: the problem hub, the key page and every answer page.
  const solveLastModified = new Date(SOLVE_UPDATED);
  const solveRoutes: MetadataRoute.Sitemap = [
    { url: `${SITE}/start`, lastModified: solveLastModified, changeFrequency: 'monthly', priority: 0.9 },
    { url: `${SITE}/solve`, lastModified: solveLastModified, changeFrequency: 'weekly', priority: 0.85 },
    ...SOLVE_PAGES.map((p) => ({
      url: `${SITE}/solve/${p.slug}`,
      lastModified: solveLastModified,
      changeFrequency: 'monthly' as const,
      priority: 0.8,
    })),
  ];

  const productRoutes: MetadataRoute.Sitemap = PRODUCTS.map((p) => ({
    url: `${SITE}/products/${p.slug}`,
    lastModified: new Date(PRODUCTS_UPDATED),
    changeFrequency: 'monthly' as const,
    priority: 0.8,
  }));

  return [...staticPages, ...productRoutes, ...solveRoutes, ...researchPages, ...docPages];
}
