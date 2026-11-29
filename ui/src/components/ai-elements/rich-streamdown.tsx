import type { ComponentProps } from "react";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { rehypeUserMentions, remarkUserText } from "@/lib/user-markdown";

const plugins = { cjk, code, math, mermaid };

export function RichStreamdown(props: ComponentProps<typeof Streamdown>) {
  return <Streamdown plugins={plugins} {...props} />;
}

// What the user typed: GFM plus literal HTML and hard line breaks; the HTML parser (`raw`) is left
// out, so no tag the user wrote reaches the page. Sanitize and harden still run on the result.
const userRemarkPlugins = [...Object.values(defaultRemarkPlugins), remarkUserText];
const userRehypePlugins = [
  ...Object.entries(defaultRehypePlugins).filter(([name]) => name !== "raw").map(([, plugin]) => plugin),
  rehypeUserMentions,
];

/** The user's own message as Markdown: same renderer and styles as the assistant's replies. */
export function UserStreamdown(props: ComponentProps<typeof Streamdown>) {
  return (
    <Streamdown
      plugins={plugins}
      mode="static"
      parseIncompleteMarkdown={false}
      remarkPlugins={userRemarkPlugins}
      rehypePlugins={userRehypePlugins}
      {...props}
    />
  );
}
