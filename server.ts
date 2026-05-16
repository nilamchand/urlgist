import express, { type Request, type Response } from "express";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import Anthropic from "@anthropic-ai/sdk";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY is not set. Export it before starting the server.");
  process.exit(1);
}

const anthropic = new Anthropic();
const app = express();
const PORT = Number(process.env.PORT ?? 5050);
const MAX_CONTENT_CHARS = 60_000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

type Extracted = {
  title: string | null;
  byline: string | null;
  siteName: string | null;
  excerpt: string | null;
  content: string;
  finalUrl: string;
};

async function fetchAndExtract(rawUrl: string): Promise<Extracted> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("That doesn't look like a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are supported.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let res: Response_;
  try {
    res = (await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (urlgist) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    })) as unknown as Response_;
  } catch (err) {
    throw new Error(
      `Couldn't fetch the URL: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    throw new Error(`Fetch failed with HTTP ${res.status}.`);
  }
  const html = await res.text();

  const dom = new JSDOM(html, { url: res.url });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  let content = (article?.textContent ?? dom.window.document.body?.textContent ?? "").trim();
  content = content.replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n");

  if (!content) {
    throw new Error("Couldn't extract any readable text from that page.");
  }

  if (content.length > MAX_CONTENT_CHARS) {
    content = content.slice(0, MAX_CONTENT_CHARS) + "\n\n[truncated]";
  }

  return {
    title: article?.title ?? dom.window.document.title ?? null,
    byline: article?.byline ?? null,
    siteName: article?.siteName ?? null,
    excerpt: article?.excerpt ?? null,
    content,
    finalUrl: res.url,
  };
}

type Response_ = {
  ok: boolean;
  status: number;
  url: string;
  text(): Promise<string>;
};

const SYSTEM_PROMPT = `You read web pages and write concise gists for busy readers.

For any input page, produce:
1. A one-sentence summary (what this page is, plain English).
2. 3-6 bullet points capturing the most important specifics: key facts, claims, numbers, features, or takeaways. Skip filler and navigation.
3. If the page is a product listing, include price, key specs, and who it's for.
4. If it's a blog/article, include the main thesis and any concrete recommendations.

Use Markdown. Keep the whole gist under 200 words. Don't repeat the title verbatim; assume the reader can see it.`;

app.post("/gist", async (req: Request, res: Response) => {
  const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (!url) {
    res.status(400).json({ error: "Provide a URL in the request body." });
    return;
  }

  try {
    const extracted = await fetchAndExtract(url);

    const userPrompt = [
      `URL: ${extracted.finalUrl}`,
      extracted.title ? `Title: ${extracted.title}` : null,
      extracted.siteName ? `Site: ${extracted.siteName}` : null,
      extracted.byline ? `Author: ${extracted.byline}` : null,
      "",
      "Page content:",
      extracted.content,
    ]
      .filter(Boolean)
      .join("\n");

    const message = await anthropic.messages.create({
      model: "claude-opus-4-7",
      max_tokens: 1024,
      thinking: { type: "disabled" },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPrompt }],
    });

    const gist = message.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("\n")
      .trim();

    res.json({
      gist,
      meta: {
        title: extracted.title,
        siteName: extracted.siteName,
        byline: extracted.byline,
        finalUrl: extracted.finalUrl,
      },
      usage: message.usage,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("/gist failed:", msg);
    res.status(500).json({ error: msg });
  }
});

app.listen(PORT, () => {
  console.log(`urlgist listening on http://localhost:${PORT}`);
});
