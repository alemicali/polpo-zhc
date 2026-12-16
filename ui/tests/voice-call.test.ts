import { describe, expect, test } from "vitest";
import { readyChunk, speakable } from "../src/lib/voice-call";

describe("voice call text", () => {
  test("only complete sentences go to the voice", () => {
    expect(readyChunk("Ciao, come")).toBe("");
    expect(readyChunk("Ciao! Come stai? Io be")).toBe("Ciao! Come stai?");
    expect(readyChunk("Prezzo 3.5 euro")).toBe("");
    // a long clause goes at its last comma
    const long = "Allora, ho controllato il calendario di domani mattina, e poi anche quello del";
    expect(readyChunk(long)).toBe("Allora, ho controllato il calendario di domani mattina,");
  });

  test("markdown, links and code are not read aloud", () => {
    expect(speakable("**Fatto**: vedi [il report](https://x.y/z) e `npm i`.").trim()).toBe("Fatto: vedi il report e npm i.");
    expect(speakable("- uno\n- due").trim()).toBe("uno\ndue");
    expect(speakable("```js\nx()\n```ok")).toContain("ok");
  });
});
