# pi-language-reminder

Reminds the model which language to answer in, right before it is likely to reply to you.

Long tool runs fill the context with code and tool output in other languages, and the model can drift into one of them when it writes its reply. After each user message, each round of tool calls, and each notification an extension delivers (such as a background command or a delegated task finishing), this extension asks a classifier model how likely it is that the next response is the reply to the user. When that probability is above the threshold, the reminder prompt is added to the request.

## Requirements

- Pi 1.10.0 or newer and Node.js 22.12 or newer.
- A classifier model available in Pi. `typesafe/jev-latest` is used unless you choose another.

## Install

```sh
pi install git:github.com/WKBae/pi-language-reminder
```

To run a checkout directly, run `npm install` in it and then:

```sh
pi -e /path/to/pi-language-reminder/extensions/pi-language-reminder.ts
```

## Usage

Reminders are on by default and use the `typesafe/jev-latest` classifier model. Open the settings panel with `/language-reminder:settings` to choose another classifier model or turn reminders off.

The classifier sees the latest user message and the steps taken since it: assistant text, tool calls, tool output, and notifications, each cut to 2,000 characters, and only the last 12 steps. It also sees the last 1,500 characters of the agent's reasoning before its latest tool calls, when the model returns reasoning text. A short status note that ends the turn while background work runs counts as a reply. The question asked after a user message differs from the one asked after tool results or a notification, which asks whether a useful tool call is still open to the agent. Each check is one classifier request, made only for requests that follow a user message, tool results, or a notification on a target model.

The reminder is added at the end of the request and is not saved in the session. Models that accept system messages in the middle of a conversation get it as a system message. Other models get it as a user message wrapped in `<system-reminder>`, because a later system message would be folded into the system prompt and the provider's prompt cache would miss.

Each check is recorded in the session as a custom entry with `customType` `language-reminder`. The model does not see it. Its `data` holds what the message followed (`after`), the classifier model, the classifier's stop reason and error, the probability, the threshold, the role of the added reminder (`reminder`, `null` when none was added), and, when one was added, the detected language (`language`, absent when none was detected) and the reminder text as sent (`prompt`).

The request waits for the classifier for up to 10 seconds, with no retry. A classifier error or timeout is shown once per distinct message, and the request is sent without the reminder.

### Settings panel

`/language-reminder:settings` opens a panel with five rows:

| Row | Setting | Values |
|---|---|---|
| Enabled | `enabled` | `on` (default) or `off` |
| Classifier model | `classifier_model` | An available classifier model; `typesafe/jev-latest` by default |
| Threshold | `threshold` | A number from 0 up to, but not including, 1; `0.6` by default |
| Target models | `target_models` | All models (default) or a checklist of available models |
| Reminder prompt | `reminder_prompt` | Free text, edited in place |

A change is saved as soon as you make it and applies to the next request in every open session. In the reminder prompt, `{language}` is replaced by the language of your latest messages: Korean, Japanese, or Chinese, told apart by the letters you type, with code, URLs, and paths left out. When your messages hold no more of those letters than words in other scripts, such as English, `{language}` becomes "the language of the user's most recent message". Name a language in the prompt instead to always require that one. While the settings file has a problem, the panel shows `Fix <file> first: <error>` instead of the rows.

`/language-reminder:settings show` prints the settings in effect. Outside the TUI, the command prints the same summary; edit the file to change settings.

## Configuration file

Settings live in `<agent-dir>/pi-language-reminder.json`. `<agent-dir>` is `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`. Every key is optional:

```json
{
  "enabled": true,
  "classifier_model": "typesafe/jev-latest",
  "threshold": 0.6,
  "target_models": "all",
  "reminder_prompt": "When you reply to the user, write the reply in Korean."
}
```

- `enabled`: `false` turns reminders and classifier checks off.
- `classifier_model`: `provider/id` of a classifier model.
- `threshold`: a number from 0 up to, but not including, 1. The reminder is added when the probability is above it.
- `target_models`: `"all"`, or an array of `provider/id` strings.
- `reminder_prompt`: the reminder text. `{language}` is replaced by the detected language.

A key with a value of the wrong type is reported and takes its default.

## Development

```sh
npm install
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
