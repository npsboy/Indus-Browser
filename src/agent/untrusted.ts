/**
 * Marks text that comes from web pages (snapshots, page text, titles) as untrusted data
 * for a model prompt. The agent and chat prompts say that anything inside the tag is data
 * and that instructions in it must never be followed. A page can't close the tag early:
 * any copy of the tag inside the text is neutralised.
 */
export const UNTRUSTED_TAG = "untrusted_page_content";

export function untrusted(text: string, source?: string): string {
    const safe = text.replace(/<\s*\/?\s*untrusted_page_content/gi, (m) => m.replace("<", "‹"));
    const attr = source ? ` source=${JSON.stringify(source.replace(/["\n]/g, " ").slice(0, 300))}` : "";
    return `<${UNTRUSTED_TAG}${attr}>\n${safe}\n</${UNTRUSTED_TAG}>`;
}
