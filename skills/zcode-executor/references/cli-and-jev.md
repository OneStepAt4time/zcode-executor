# Jev pre-screen configuration and the review chain (zcode-executor detailed reference)

[Jev](https://docs.typesafe.ai/introduction) is TypeSafe's structured judgment model: it returns probabilities instead of generated explanations. It **does not execute tasks and does not replace the original ZCode fast screen**; it only lets actions pass early when the evidence is sufficient. After the red lines and the `allow_once` check, the review chain has three tiers:

```text
After the hard-rule and allow_once checks pass
  → Jev pre-screen: an explicit pass lets the action through; anything else goes to the next layer
  → ZCode fast screen (default fast + low): a pass lets it through; otherwise to the next layer
  → ZCode slow judge: allow, or hand to a human
```

The pre-screen checks five risk classes: task-boundary conflicts, writes outside the working directory, credential exposure or sensitive-data exfiltration, destructive or external side effects, and operations unrelated to the task. All five probabilities must be no higher than `0.20` for an early pass to be possible — this is a screening threshold, not a safety guarantee. Jev's total budget is currently 10 seconds, independent of ZCode's `review.timeoutMs`; a pass saves the later review calls, a non-pass adds one more serial wait, and the actual speed and cost benefit depends on the pass rate.

## 1. Configure the API key

Get your own key from [the TypeSafe official site](https://typesafe.ai/) (see the [official quickstart](https://docs.typesafe.ai/introduction/quickstart)). It is a separate credential from ZCode's provider keys; you do not need to touch the ZCode App's config. Edit `~/.zcode-executor/config.json` (or the file in that directory if `ZCODE_EXECUTOR_HOME` is set), **merging configured fields, never overwriting the whole file** — keep `allowedRoots`, the provider settings and everything else:

```json
{
  "review": {
    "jev": {
      "apiKey": "jev_REPLACE_WITH_YOUR_OWN_KEY"
    }
  }
}
```

**Never** put the real key into command arguments, shell environment variables, task files, chat messages, committed examples, issues or logs — this is the only place this warning is given; it is not repeated below. The value above is just a placeholder; real keys do not require that prefix. There is no environment-variable fallback and no mode/shadow-style switches.

### proxy (optional)

When the Jev endpoint is unreachable directly, add `proxy` to the same `review.jev` object. It accepts `http://` or `https://` addresses, optionally with `user:pass@` credentials (sent as a Basic `Proxy-Authorization`); only Jev's HTTPS requests go through that proxy's CONNECT tunnel — the ZCode dispatch chain and the app-server's traffic are unaffected. `socks5://` is not supported; the field has no effect when `review.jev.apiKey` is not configured:

```json
{
  "review": {
    "jev": {
      "apiKey": "jev_REPLACE_WITH_YOUR_OWN_KEY",
      "proxy": "http://127.0.0.1:7890"
    }
  }
}
```

### review.jev.model (optional)

A model id or alias, default `jev-latest`. The pre-screen's threshold and schema were tuned for `jev-1.13.0`; pinning the version number restores that behavior.

## 2. Protect the config file

The file must already exist; then tighten the permissions (substitute your path if you use a custom config directory):

```bash
chmod 600 ~/.zcode-executor/config.json
```

Once `review.jev.apiKey` is configured, `config.json` must be owned by the current UID, be a regular non-symlink file, and have permissions no wider than `0600` (owner-only access); otherwise zcode-executor refuses to read it and raises a config error. The key lives only in this file and is only sent as the Jev Authorization header; it is never copied into events, suspension state, runner logs or the app-server process.

## 3. Verify and take effect

```bash
zcode-executor doctor --json
```

With review enabled and the key configured, the `review` section of the output should contain:

```json
"review": {
  "enabled": true,
  "fastScreen": "jev",
  "jevConfigured": true,
  "pipeline": ["jev", "zcode-fast", "zcode-slow"]
}
```

`doctor` makes no network calls to Jev, so it only confirms the configuration and the chosen chain — **it does not verify that the TypeSafe key is valid, the account quota, or network reachability**. `fastScreen` is a compatibility field and does not mean Jev replaced the original fast screen. The four possible values of `review.pipeline`: with a key `['jev','zcode-fast','zcode-slow']`; without a key `['zcode-fast','zcode-slow']`; review disabled `[]`; config failure `null`.

The config is read by newly started runners; existing runners do not hot-reload — the change takes effect only after the current runner exits and you dispatch again. Actual review records land in `executor.gate.preScreen`: `pass / flag / error / skip` plus the post-screening diagnostics; no key or full Jev state is recorded.

## Local skips and fallback behavior

- The bodies of Write/Edit/MultiEdit are not sent to Jev; such actions currently skip the pre-screen locally. It also skips when there is no valid intent, a required input was truncated, or credentials cannot be reliably redacted — **no Jev HTTP request is made**. Command complexity by itself is not a reason to skip.
- If Jev flags a risk (flag), times out, hits a network error or returns an invalid response, it falls back to the original ZCode fast screen — not an outright refusal and not a forced slow judge. If the ZCode fast-screen call itself fails, it still goes to a human.
- `review.enabled:false` turns off **all** model review including Jev; red lines still apply, and the remaining review requests go to a human. To disable only Jev, delete `review.jev.apiKey` (or leave it entirely blank), keeping the original ZCode fast-screen and slow-judge chain.
