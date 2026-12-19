"""Carry the original NeverSSH worker's JSON lines through a dedicated Jupyter PTY."""

import asyncio
import codecs
import json
import secrets
import shlex
import sys

MAX_RECORD = 65536
INPUT_CHUNK = 2048


class AdapterError(Exception):
    """A fixed error safe to display without leaking terminal output or SDK credentials."""


def worker_command(uv, python, bootstrap):
    interpreter = [python]
    if uv is not None:
        interpreter = [
            uv,
            "--quiet",
            "run",
            "--no-project",
            "--no-config",
            "--offline",
            "--no-python-downloads",
            "--python",
            python,
            "python",
        ]
    # These values travel through an interactive terminal before raw mode takes effect.
    argv = [*interpreter, "-I", "-B", "-u", "-c", bootstrap]
    if not all(value and value.isprintable() for value in argv):
        raise AdapterError("Invalid worker launch argument.")
    return shlex.join(argv)


async def receive(socket):
    while True:
        opcode, payload = await socket.recv_frame()
        if opcode == 9:
            await socket.send_pong(payload)
        elif opcode == 8:
            raise AdapterError("Terminal connection closed unexpectedly.")
        elif opcode in (1, 2):
            event = json.loads(payload)
            if event[0] == "disconnect":
                raise AdapterError("Notebook terminal disconnected.")
            if event[0] == "stdout":
                return event[1]


async def send(socket, text):
    await socket.send_text(json.dumps(["stdin", text], ensure_ascii=False))


async def start(socket, command, nonce):
    # The initial line may be echoed. Only printf emits the literal control bytes.
    # Keep the worker's own diagnostics separate from protocol stdout. Bash tasks
    # still have their own stdout and stderr records inside the worker protocol.
    marker = "\x1e" + nonce + "\x1f"
    launch = (
        "unset HISTFILE; stty raw -echo && { "
        f"printf '\\036{nonce}\\037'; "
        f"{command} 2>/dev/null; "
        f"printf '\\036{nonce}:%s\\037\\n' \"$?\"; exit; }}\r"
    )
    if len(launch.encode()) > 4095:
        raise AdapterError("Worker launch exceeds the terminal's initial line limit.")
    await send(socket, launch)
    prelude = ""
    while marker not in prelude:
        prelude += await receive(socket)
        if len(prelude) > MAX_RECORD:
            raise AdapterError("Terminal did not enter raw mode.")
    return prelude.partition(marker)[2]


async def forward_input(socket, reader):
    # Writes are bounded, ordered, and may split a multibyte character.
    decoder = codecs.getincrementaldecoder("utf-8")()
    while chunk := await reader.read(INPUT_CHUNK):
        text = decoder.decode(chunk)
        if text:
            await send(socket, text)
            # Let the gateway drain the PTY between slices of a large request.
            if len(chunk) == INPUT_CHUNK:
                await asyncio.sleep(0.006)
    decoder.decode(b"", final=True)
    raise AdapterError("NeverSSH closed its input before shutdown.")


async def forward_output(socket, pending, nonce, output):
    # Record boundaries are independent of WebSocket boundaries. Hold the worker's
    # bye until we know the remote process also exited cleanly.
    exit_prefix = "\x1e" + nonce + ":"
    while True:
        while "\n" not in pending:
            if len(pending) > MAX_RECORD:
                raise AdapterError("Worker output exceeds the protocol record limit.")
            pending += await receive(socket)
        line, _, pending = pending.partition("\n")
        if len(line) > MAX_RECORD:
            raise AdapterError("Worker output exceeds the protocol record limit.")
        if line.startswith(exit_prefix):
            raise AdapterError(
                "Worker exited early. Check the Notebook's Python command and writable HOME."
            )
        message = json.loads(line)
        if message["type"] == "bye":
            async with asyncio.timeout(5):
                while "\n" not in pending and len(pending) <= MAX_RECORD:
                    pending += await receive(socket)
            if pending.partition("\n")[0] != exit_prefix + "0\x1f":
                raise AdapterError("Worker exit was not confirmed.")
            output.write(line.encode() + b"\n")
            output.flush()
            return
        output.write(line.encode() + b"\n")
        output.flush()


async def bridge(socket, command):
    nonce = secrets.token_hex(12)
    async with asyncio.timeout(10):
        initial = await start(socket, command, nonce)
    reader = asyncio.StreamReader()
    pipe, _ = await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer
    )
    try:
        async with asyncio.TaskGroup() as group:
            sender = group.create_task(forward_input(socket, reader))
            await forward_output(socket, initial, nonce, sys.stdout.buffer)
            sender.cancel()
    except ExceptionGroup as errors:
        raise errors.exceptions[0] from None
    finally:
        pipe.close()
