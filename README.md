# pi-language-reminder

Reminds the model which language to answer in, right before it is likely to reply to you.

Long tool runs fill the context with code and tool output in other languages, and the model can drift into one of them when it writes its reply. After each user message, each round of tool calls, and each notification an extension delivers (such as a background command or a delegated task finishing), this extension asks a classifier model how likely it is that the next response is the reply to the user. When that probability is above the threshold, the reminder prompt is added to the request.

## Requirements

- Pi 1.10.0 or newer and Node.js 22.12 or newer.
- A classifier model available in Pi, with credentials configured for its provider. `typesafe/jev-latest` is used unless you choose another, and it needs TypeSafe credentials.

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

The classifier sees the latest user message and the steps taken since it: assistant text and notifications cut to 2,000 characters, tool output and each tool call cut to 300 characters, at most 10 tool calls per step, and the last 1,500 characters of the reasoning of each assistant step, when the model returns reasoning text. Images appear as `[image]`. Assistant messages that ended in an error or were aborted are left out. Only the last 12 steps are kept, reaching further back when needed to include the latest assistant step. A short status note that ends the turn while background work runs counts as a reply. The question asked after a user message differs from the one asked after tool results or a notification, which asks whether a useful tool call is still open to the agent. The question for a user message is also asked when a notification arrives along with it, before the agent has responded. Each check is one classifier request, made only for requests that follow a user message, tool results, or a notification on a target model; system messages and messages left out of the context at the end of the request are skipped over when finding what the request follows. Checks are made only while Pi runs with a UI, in the TUI or RPC mode. In print (`-p`) and JSON mode, such as a delegated agent's process, no check is made.

The reminder is placed right after the message the request follows and is not saved in the conversation. Models that accept system messages in the middle of a conversation get it as a system message. Other models get it as a text part wrapped in `<system-reminder>` and appended to that message, because a later system message would be folded into the system prompt and the provider's prompt cache would miss. A model reached through a virtual model, and a run whose system prompt an extension replaced in `before_agent_start`, also get the text part, since a mid-conversation system message would not reach the model there.

Later requests in the session add every earlier reminder again at the same place, read from the check entries on the session branch, so the request prefix stays the same and the provider's prompt cache keeps hitting. A request sent again after a failure reuses the reminder of its first attempt without another check. An earlier system reminder becomes a text part when the current request cannot carry a mid-conversation system message, for example after switching models. In print and JSON mode, earlier reminders are still added at their places. While reminders are off or the model is not a target, earlier reminders are left out as well.

Each check is recorded in the session as a custom entry with `customType` `language-reminder`. The model does not see it. Its `data` holds what the message followed (`after`), the key of that message (`anchor`), the classifier model, the classifier's stop reason and error, the probability, the threshold, the role of the added reminder (`reminder`, `null` when none was added), and, when one was added, the detected language (`language`, absent when none was detected) and the reminder text as sent (`prompt`).

The request waits for the classifier for up to 10 seconds, with no retry. A classifier error or timeout is shown once until a check succeeds, and the request is sent without the reminder. After 3 failed checks in a row, checks pause for 5 minutes. When the classifier model is not available or its provider has no credentials, this is shown once and no check is made. A settings file warning goes to stderr when Pi runs without a UI. The classifier's token usage is recorded in the session with kind `classifier`.

### Settings panel

`/language-reminder:settings` opens a panel with five rows:

| Row | Setting | Values |
|---|---|---|
| Enabled | `enabled` | `on` (default) or `off` |
| Classifier model | `classifier_model` | An available classifier model; `typesafe/jev-latest` by default |
| Threshold | `threshold` | A number from 0 up to, but not including, 1; `0.6` by default |
| Target models | `target_models` | All models (default) or a checklist of available models |
| Reminder prompt | `reminder_prompt` | Free text, edited in place; saving it empty restores the default |

A change is saved as soon as you make it and applies to the next request in every open session. In the reminder prompt, `{language}` is replaced by the language of your latest messages: Korean, Japanese, or Chinese, told apart by the letters you type, with code, URLs, and paths left out. Text whose kana make up at least a quarter of its kana and Han characters is Japanese. When your messages hold no more of those letters than words in other scripts, such as English, `{language}` becomes "the language of the user's most recent message". Name a language in the prompt instead to always require that one. While the settings file has a problem, the panel shows `Fix <file> first: <error>` instead of the rows.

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

While the file is unreadable, is not valid JSON, has a value of the wrong type, or has an unknown key, a warning is shown once and reminders are off until the file is fixed. `/language-reminder:settings show` prints the error.

## Development

```sh
npm install
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
