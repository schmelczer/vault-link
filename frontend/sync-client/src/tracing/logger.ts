import { EventListeners } from "../utils/data-structures/event-listeners";

const MAX_LOG_MESSAGE_COUNT = 100_000;

export enum LogLevel {
    DEBUG = "DEBUG",
    INFO = "INFO",
    WARNING = "WARNING",
    ERROR = "ERROR"
}

const LOG_LEVEL_ORDER = {
    [LogLevel.DEBUG]: 0,
    [LogLevel.INFO]: 1,
    [LogLevel.WARNING]: 2,
    [LogLevel.ERROR]: 3
};

export function meetsLogLevel(level: LogLevel, minimum: LogLevel): boolean {
    return LOG_LEVEL_ORDER[level] >= LOG_LEVEL_ORDER[minimum];
}

export class LogLine {
    public timestamp = new Date();

    public constructor(
        public level: LogLevel,
        public message: string
    ) {}
}

export class Logger {
    public readonly onLogEmitted = new EventListeners<[message: LogLine]>();

    private readonly messages: LogLine[] = [];

    public constructor(
        private readonly limit = MAX_LOG_MESSAGE_COUNT,
        private readonly minimum = LogLevel.DEBUG
    ) {}

    public debug(message: string): void {
        this.pushMessage(message, LogLevel.DEBUG);
    }

    public info(message: string): void {
        this.pushMessage(message, LogLevel.INFO);
    }

    public warn(message: string): void {
        this.pushMessage(message, LogLevel.WARNING);
    }

    public error(message: string): void {
        this.pushMessage(message, LogLevel.ERROR);
    }

    public getMessages(mininumSeverity: LogLevel): LogLine[] {
        return this.messages.filter(
            (message) =>
                LOG_LEVEL_ORDER[message.level] >=
                LOG_LEVEL_ORDER[mininumSeverity]
        );
    }

    private pushMessage(message: string, level: LogLevel): void {
        if (!meetsLogLevel(level, this.minimum)) {
            return;
        }

        const logLine = new LogLine(level, message);

        if (this.limit > 0) {
            this.messages.push(logLine);

            if (this.messages.length > this.limit) {
                this.messages.shift();
            }
        }

        this.onLogEmitted.trigger(logLine);
    }
}
