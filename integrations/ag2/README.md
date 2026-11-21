# AG2 with an external approval

This example sends an AG2 `Agent.ask()` request to a local Open Agent API gateway. The caller can submit an agent task but cannot approve its pending file write. The operator reviews the action separately and the original request continues. The gateway's deterministic `agent/sample` writes the note; the Python app doesn't need a model API account.

## Run it

Install the [Open Agent API CLI](../../docs/install.md) and use a new, private local data directory. From this example directory, with Python 3.13 and a fresh virtual environment:

```sh
python -m pip install -r requirements.txt
export OTEL_SDK_DISABLED=true
export NO_PROXY=127.0.0.1,localhost
export OAA_DEMO_DIR="$(mktemp -d)"
oaa quickstart --dir "$OAA_DEMO_DIR" --port 18787
oaa key create --name ag2-demo --agent agent/sample --url http://127.0.0.1:18787 \
  --token-file "$OAA_DEMO_DIR/admin.token" --out "$OAA_DEMO_DIR/ag2-caller.key"
python approval_demo.py responses --key-file "$OAA_DEMO_DIR/ag2-caller.key"
```

The `chat` mode exercises Chat Completions instead. The Responses modes use `/v1/compat/responses` because AG2 sends an `instructions` field that the strict `/v1/responses` route in OAA 0.0.64 rejects. The demo supplies a short AG2 prompt so that field is a string rather than null. To try a pending write, run:

```sh
python approval_demo.py approval --key-file "$OAA_DEMO_DIR/ag2-caller.key"
```

While it waits, open the local gateway console at `http://127.0.0.1:18787/` as the operator. Find the new pending run and review the requested offline file write before approving that action. An operator using the [run API](../../docs/protocol.md) can instead inspect `GET /v1/runs/{id}` and decide the action with `POST /v1/runs/{id}/actions/{action_id}` and `{"decision":"approve"}`. The original AG2 call returns the note filename. If AG2 stops waiting before approval, inspect the original run before retrying; a timeout is not proof of cancellation.

Use `oaa stop --dir "$OAA_DEMO_DIR"` to stop this trial's gateway. The caller key does not get `approve` or `admin`; do not pass the operator's key to the Python app.

## Built With AG2

The example uses [AG2](https://ag2.ai/)'s `Agent.ask()` and the streaming `OpenAICompletionsConfig` / `OpenAIResponsesConfig` adapters. Approval is enforced by Open Agent API, not implemented by the AG2 application. See more examples in [Build with AG2](https://github.com/ag2ai/build-with-ag2).

Verified with AG2 1.3.3 and the OAA v0.0.64 source build. Both streaming modes returned the offline sample. The caller's attempt to approve received HTTP 403; the operator action then completed the same run with one artifact. No online model was called.
