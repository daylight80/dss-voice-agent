import * as cheerio from "cheerio";

export type PageLink = { href: string; text: string };

export type ExtractedPage = {
  title: string;
  text: string;
  links: PageLink[];
  jsonLd: unknown[];
  tel: string[];
  mailto: string[];
};

/** Readable text, links and JSON-LD. Scripts, styles and hidden nodes are dropped. */
export function extractPage(html: string, pageUrl: string): ExtractedPage {
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(html);
  } catch {
    return { title: "", text: "", links: [], jsonLd: [], tel: [], mailto: [] };
  }
  $("[hidden], [aria-hidden='true']").remove();
  const jsonLd: unknown[] = [];
  $('script[type="application/ld+json"]').each((_index, element) => {
    const raw = $(element).text();
    try {
      jsonLd.push(JSON.parse(raw));
    } catch {
      // Ignore a block that is not JSON.
    }
  });
  $("script, style, noscript, template, svg, iframe").remove();
  $("h1, h2, h3, h4, p, li, div, td, th, br").append(" ");
  const tel = new Set<string>();
  const mailto = new Set<string>();
  const links: PageLink[] = [];
  $("a[href]").each((_index, element) => {
    const href = $(element).attr("href") ?? "";
    const text = $(element).text().replace(/\s+/g, " ").trim();
    if (href.toLowerCase().startsWith("tel:")) tel.add(decodeURIComponent(href.slice(4)));
    else if (href.toLowerCase().startsWith("mailto:")) mailto.add(href.slice(7).split("?")[0] ?? "");
    else if (href && !href.startsWith("#")) {
      try {
        links.push({ href: new URL(href, pageUrl).href, text });
      } catch {
        // Skip a link the URL parser refuses.
      }
    }
  });
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  const text = $("body").text().replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
  return { title, text, links, jsonLd, tel: [...tel], mailto: [...mailto] };
}

const PREFERRED = /price|lesson|area|contact|about|faq|instructor|team|hour/i;

export function linkScore(link: PageLink): number {
  return PREFERRED.test(`${link.href} ${link.text}`) ? 0 : 1;
}
