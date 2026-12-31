import { MAX_LOG_MESSAGE_COUNT } from "../consts";
import {
    EventListeners,
    type EventSource
} from "../utils/data-structures/event-listeners";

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

function meetsLogLevel(level: LogLevel, minimum: LogLevel): boolean {
    return LOG_LEVEL_ORDER[level] >= LOG_LEVEL_ORDER[minimum];
}

export interface LogLine {
    readonly timestamp: Date;
    readonly level: LogLevel;
    readonly message: string;
}

export class Logger {
    readonly #emitted = new EventListeners<[message: LogLine]>();
    readonly #messages: LogLine[] = [];

    public constructor(
        private readonly limit = MAX_LOG_MESSAGE_COUNT,
        private readonly minimum = LogLevel.DEBUG
    ) {}

    public get onLogEmitted(): EventSource<[message: LogLine]> {
        return this.#emitted.source;
    }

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

    public getMessages(minimum: LogLevel): LogLine[] {
        return this.#messages.filter((message) =>
            meetsLogLevel(message.level, minimum)
        );
    }

    private pushMessage(message: string, level: LogLevel): void {
        if (!meetsLogLevel(level, this.minimum)) {
            return;
        }

        const logLine = Object.freeze({
            level,
            message,
            timestamp: new Date()
        });

        if (this.limit > 0) {
            this.#messages.push(logLine);

            if (this.#messages.length > this.limit) {
                this.#messages.shift();
            }
        }

        this.#emitted.trigger(logLine);
    }
}
