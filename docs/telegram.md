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
  `telegram_send_contact`, `telegram_send_poll`, `telegram_send_buttons`, `telegram_send_dice`,
  `telegram_send_keyboard`, `telegram_send_invoice` (with Stars payments on), `telegram_message` and
  `telegram_topic` (see [Editing, pinning and topics](#editing-pinning-and-topics)).
  In a Telegram chat they write to that chat by default, or to another chat by name. An agent with
  an `allowedTools` list gets only the ones it names (`telegram_*` for all).

## Reply buttons: choices, location, contact

`{ type: "keyboard", text, buttons: [[{ text, request? }]], placeholder?, once?, remove? }` puts
buttons under the person's typing box. A tap sends the button's text, or with `request:
"location"` their position and with `request: "contact"` their contact card with the phone number
(they arrive as `[location: …]` / `[contact card: …]`). The keyboard hides once used (`once: false`
keeps it); `remove: true` takes it away. Agents use `telegram_send_keyboard`; REST, MCP, SDK and the
dashboard send it like any rich message.

## Mini Apps

A link button with `app` instead of `url` (`{ text, app: "https://…" }`) opens the page as a Telegram
Mini App (private chats); so does a reply button with `app`, and what the page sends back with
`Telegram.WebApp.sendData()` reaches the agent as `[from the app "Button": …]` (event `app_data`).
With **Mini App** set in the channel settings (`gateway.miniApp: { text, url }`; MCP
`polpo_channel_setup` `mini_app_url`, `mini_app_text`) the bot's menu button opens that page; empty,
it is the usual command menu.

## Editing, pinning and topics

What is already in a chat can be changed, as Polpo or an agent's bot:

- **edit** the text of a message the bot sent, **delete** a message, **pin** one at the top of the
  chat (optionally without notifying) or **unpin** (without an id: the latest pin);
- in a group with topics on (a forum): **create** a topic (its number comes back, to send to it with
  `topic`), **rename**, set its **icon**, **close**, **reopen** or **delete** one with all its messages.
  A topic's icon is a colour or one of Telegram's own topic emoji (🔧 💡 ⚙️ 🎮 …; asking for another
  one lists them): Telegram does not take an uploaded image. For a topic's picture, send an image there
  and pin it.

Pinning and topics need the bot to be an admin with those rights. Agents get `telegram_message`
(edit, delete, pin, unpin) and `telegram_topic`; an agent deletes only messages a bot sent there
since the server started (rich sends: the ids its tools returned), and in an endpoint's chat it can
only edit or delete its own messages. Everywhere else: REST `POST /telegram/manage { to, agent?, action }`
with `action` one of `{ action: "edit", messageId, text }`, `delete`, `pin` (`silent?`), `unpin`,
`topic_create` (`name`, `iconColor?`, `icon?`), `topic_rename`, `topic_icon` (`topic`, `icon`), `topic_close`, `topic_reopen`, `topic_delete`
(`topic`); MCP `polpo_telegram_manage` (deleting needs `confirm`), Polpo's chat `telegram_manage`,
SDK `client.manageTelegram()`, React `useTelegram().manage`, and **Manage the chat** in the
channel's sheet (deleting asks again).

## Payments in Stars

Off by default. With **Payments in Stars** on (`gateway.starsPayments: true`; MCP
`stars_payments`):

- an invoice `{ type: "invoice", title, description, stars, payload?, photoUrl? }` asks for a payment
  in Telegram Stars (1–10,000); agents get `telegram_send_invoice` only on channels where it is on;
- Telegram's last check before paying is accepted at once (with payments off it is declined);
- a paid invoice reaches the agent as `[paid ⭐ 50 for "payload"]`, so it can deliver what was bought,
  and is an event (`payment`: `stars`, `payload`, `chargeId`); a refund is `refund`;
- a payment can be given back: **Refund** next to it under **Received**, REST
  `POST /telegram/refund { channel, userId, chargeId }`, MCP `polpo_telegram_refund` (with
  `confirm`), SDK `client.refundTelegramStars()`, React `useTelegram().refund`.

Stars are Telegram's currency for digital goods and services; what the bot earns is in BotFather
(Balance), where it is withdrawn.

## Live replies

With **Live replies** on (channel settings, `gateway.liveReplies: true`; MCP `polpo_channel_setup`
`live_replies`), the answer appears while the agent writes it: one message, updated about once a
second (Telegram's edit limit) with a ▍ cursor, which then becomes the final formatted answer. An
answer that is not plain text (a voice reply, buttons, files, a reaction) replaces it. Off by default.

## What people send, and what happens to messages

Besides text, photos, voice notes and files, the agent reads:

| What | The line the agent reads |
|---|---|
| A location / live location | `[location: 45.46420, 9.19000 https://maps.google.com/?q=…]` |
| A place (venue) | `[place: Bar Roma, Via Roma 1 (…) https://maps…]` |
| A contact card | `[contact card: Mario Rossi, +39 333 …]` |
| A poll or quiz | `[poll: Pizza o sushi? — Pizza / Sushi]` |
| A dice | `[threw 🎲: 4]` |
| A sticker | `[sticker 😀]` |

Edits, reactions and votes in polls the bot sent are not answered. In a private chat they come
with the person's next message, first: `[Since the last message: Ada edited a message to: «…»;
Ada reacted 👍 to a message]`. In a group they are context for the next turn, like unaddressed
messages. A live location moving only updates the event log. Telegram sends reactions to bots in
private chats and in groups where the bot is an admin; votes only for non-anonymous polls.

Each one is also an event, `channel:telegram-event` (`kind`: `location`, `live_location`, `venue`,
`contact`, `poll`, `dice`, `sticker`, `edited`, `reaction`, `poll_answer`; `chatId`, `threadId`,
`messageId`, `from`, `text`, `data`), which notification rules can act on, and is kept (the latest
200 per channel, in memory):

- **REST** `GET /telegram/events?channel=&kind=&chat=&limit=`.
- **MCP** `polpo_telegram_events`, `telegram_events` in Polpo's chat.
- **SDK** `client.getTelegramEvents()`; React `useTelegram({ channel }).events`, live.
- **Dashboard**: the Telegram channel's sheet, **Received**.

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
