import { LogLevel, type LogLine } from "sync-client";

const colors = { DEBUG: 36, INFO: 32, WARNING: 33, ERROR: 31 };

export function formatLogLine(line: LogLine, color = false): string {
    const level = color
        ? `\x1b[${colors[line.level]}m${line.level}\x1b[0m`
        : line.level;
    return `${line.timestamp.toISOString()} ${level} ${line.message}`;
}

export function printLog(line: LogLine): void {
    const stream =
        line.level === LogLevel.ERROR || line.level === LogLevel.WARNING
            ? process.stderr
            : process.stdout;
    stream.write(
        formatLogLine(line, Boolean(stream.isTTY && !(process.env.NO_COLOR ?? ""))) +
            "\n"
    );
}
