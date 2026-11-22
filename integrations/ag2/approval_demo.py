import argparse
import asyncio
from pathlib import Path

from ag2 import Agent
from ag2.config import OpenAICompletionsConfig, OpenAIResponsesConfig


async def run(args: argparse.Namespace) -> None:
    chat = args.mode == "chat"
    config = OpenAICompletionsConfig if chat else OpenAIResponsesConfig
    # AG2 includes instructions in Responses requests.
    api_path = "/v1" if chat else "/v1/compat"
    token = args.key_file.read_text(encoding="utf-8").strip()
    if not token:
        raise SystemExit("The caller key file is empty.")

    agent = Agent(
        "offline-approval-demo",
        prompt="Use the local offline sample agent.",
        config=config(
            model="agent/sample",
            base_url=f"http://127.0.0.1:{args.port}{api_path}",
            api_key=token,
            streaming=True,
        ),
    )
    prompt = (
        "Please ask for approval before writing the offline sample note."
        if args.mode == "approval"
        else "Say hello in one sentence."
    )
    try:
        reply = await asyncio.wait_for(agent.ask(prompt), timeout=90)
    except TimeoutError:
        raise SystemExit(
            "Stopped waiting. Check the original run in Open Agent API before resubmitting."
        ) from None
    print(reply.body)


def main() -> None:
    parser = argparse.ArgumentParser(description="Call an offline OAA agent from AG2.")
    parser.add_argument("mode", choices=("chat", "responses", "approval"))
    parser.add_argument("--port", type=int, default=18787)
    parser.add_argument("--key-file", type=Path, required=True, help="Scoped caller key file")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535.")
    asyncio.run(run(args))


if __name__ == "__main__":
    main()
