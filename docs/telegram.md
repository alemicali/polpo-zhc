# Telegram

Polpo's Telegram bots (one per channel, or an agent's own bot) answer people and groups, and send
messages on their own: text and files, and rich messages.

## Rich messages

One rich message is one of:

| `type` | What | Fields |
|---|---|---|
| `media` | A photo, video, audio, document, GIF (`animation`), sticker or voice note | `kind`, `file` (workspace path) or `url` (https), `caption?`, `spoiler?` |
| `album` | 2–10 photos and videos together | `items: [{ kind: "photo" \| "video", file \| url, caption? }]` |
| `location` | A point on the map; `livePeriod` (60–86400 s) makes it live | `latitude`, `longitude`, `livePeriod?` |
| `venue` | A place with a name and address | `latitude`, `longitude`, `title`, `address` |
| `contact` | A contact card | `phone`, `firstName`, `lastName?` |
| `poll` | A poll (2–12 options) or a quiz | `question`, `options`, `multiple?`, `anonymous?`, `quiz?: { correct, explanation? }` |
| `buttons` | A message with link buttons (rows) | `text`, `buttons: [[{ text, url }]]` |
| `dice` | An animated dice / dart / ball… | `emoji?` (🎲 🎯 🏀 ⚽ 🎳 🎰) |

Telegram's limits are checked before sending: captions 1,024 characters, files 50 MB, poll
question 300, options 100 each, quiz explanation 200, https links only.

Surfaces:

- **REST** `POST /telegram/send` `{ to, topic?, agent?, message }` (or `text` / `files`, not both),
  answers `{ sent, bot, ids, to }`. `GET /telegram/chats` lists bots, groups, topics and people.
- **MCP** `polpo_telegram_send` (preview without `confirm`), `telegram_send` in Polpo's chat.
- **SDK** `client.sendTelegram()`, `client.getTelegramChats()`; React `useTelegram()`.
- **Dashboard**: the Telegram channel's sheet, **Send a message**.
- **Agents**: `telegram_send_media`, `telegram_send_album`, `telegram_send_place`,
  `telegram_send_contact`, `telegram_send_poll`, `telegram_send_buttons`, `telegram_send_dice`.
  In a Telegram chat they write to that chat by default, or to another chat by name. An agent with
  an `allowedTools` list gets only the ones it names (`telegram_*` for all).

## Endpoint turns

When an agent endpoint answers a Telegram chat, the telegram tools in its endpoint's tools can only
answer that person, with https URLs (no workspace files). `image_generate` creates the image with
the agent's image model and sends it as a photo (2–4 as an album).

## One answer per turn

If the agent already answered in the chat with its own tools (`send_message`, link buttons), its
final text is not sent again; files it produced still are. A voice reply is not followed by the
same text: the text goes in the caption when it fits, otherwise it is only said.

## The agent's voice

`voice: { gender?, name?, provider? }` on the agent. `provider` (`elevenlabs`, `openai`, `edge`)
picks the service first; without it the voice name says which (a 20-character id is ElevenLabs,
`it-IT-…Neural` is Edge, `onyx` is OpenAI), then the others in order, Edge last. Keys: the agent's
vault (`elevenlabs` / `openai`, field `key`) or the server's `ELEVENLABS_API_KEY` / `OPENAI_API_KEY`.

To choose a voice by ear: `GET /voices?agent=&provider=&language=` lists the voices of each
available service (ElevenLabs: the account's own voices), `POST /voices/preview` makes a short
sample. MCP `polpo_voices_list` (`voices_list` in Polpo's chat), SDK `listVoices()` /
`previewVoice()`, React `useVoices()`, and the **Pick a voice** menu with ▶ on the agent page
(Tools → Voice and images).
