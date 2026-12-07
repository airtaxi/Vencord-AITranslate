/*
 * AITranslate, a Vencord plugin
 * Copyright (c) 2026 Howon Lee
 * SPDX-License-Identifier: MIT
 */

import { Logger } from "@utils/Logger";
import { PluginNative } from "@utils/types";
import { Message } from "@vencord/discord-types";
import { ChannelStore, GuildMemberStore, MessageStore, UserStore } from "@webpack/common";

import { isDmChannelEnabled, isGuildEnabled, REASONING_EFFORT_UNSET, settings } from "./settings";

const Native = VencordNative.pluginHelpers.AITranslate as PluginNative<typeof import("./native")>;
const logger = new Logger("AITranslate");

const NO_TRANSLATION_MARKER = "[[NO_TRANSLATION]]";
const MAX_CONCURRENT_REQUESTS = 3;
const MAX_CACHED_ENTRIES = 2000;
const MAX_CONTEXT_MESSAGE_LENGTH = 600;
const MAX_INTERLEAVED_CONTEXT_MESSAGES = 30;
const MAX_BATCH_SOURCE_LENGTH = 8000;
const BATCH_COLLECT_DELAY_MS = 100;
const WEB_REQUEST_TIMEOUT_MS = 120_000;
const DISCORD_EPOCH = 1420070400000n;

const NON_TEXT_PATTERNS = [
    /```[\s\S]*?```/g,
    /`[^`\n]*`/g,
    /<a?:\w+:\d+>/g,
    /<(?:@[!&]?|#)\d+>/g,
    /<\/[^:>]+:\d+>/g,
    /<t:-?\d+(?::\w)?>/g,
    /https?:\/\/\S+/g
];

export type TranslationStatus = "pending" | "done" | "skipped" | "error" | "hidden";

export interface TranslationEntry {
    status: TranslationStatus;
    source: string;
    text?: string;
    error?: string;
}

interface QueueItem {
    message: Message;
    source: string;
    entry: TranslationEntry;
    /** Sends the message in a request of its own instead of grouping it with other messages. */
    single: boolean;
}

const entries = new Map<string, TranslationEntry>();
const listeners = new Map<string, Set<() => void>>();
const queue: QueueItem[] = [];
let activeRequests = 0;
let isPumpScheduled = false;

export function getTranslation(messageId: string) {
    return entries.get(messageId);
}

export function subscribeTranslation(messageId: string, listener: () => void) {
    let messageListeners = listeners.get(messageId);
    if (!messageListeners) {
        messageListeners = new Set();
        listeners.set(messageId, messageListeners);
    }

    messageListeners.add(listener);

    return () => {
        messageListeners.delete(listener);
        if (!messageListeners.size) listeners.delete(messageId);
    };
}

function setEntry(messageId: string, entry: TranslationEntry) {
    entries.delete(messageId);
    entries.set(messageId, entry);

    if (entries.size > MAX_CACHED_ENTRIES) {
        const oldestId = entries.keys().next().value;
        if (oldestId) entries.delete(oldestId);
    }

    listeners.get(messageId)?.forEach(listener => listener());
}

export function clearTranslations() {
    queue.length = 0;
    const messageIds = [...entries.keys()];
    entries.clear();
    for (const messageId of messageIds)
        listeners.get(messageId)?.forEach(listener => listener());
}

export function getMessageText(message: Message) {
    return message.content || message.messageSnapshots?.[0]?.message.content || "";
}

function getSnowflakeTimestamp(id: string) {
    try {
        return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
    } catch {
        return 0;
    }
}

function isOlderSnowflake(id: string, otherId: string) {
    return id.length !== otherId.length ? id.length < otherId.length : id < otherId;
}

function compareMessages(a: Message, b: Message) {
    if (a.id === b.id) return 0;
    return isOlderSnowflake(a.id, b.id) ? -1 : 1;
}

function hasTranslatableText(text: string) {
    const stripped = NON_TEXT_PATTERNS.reduce((result, pattern) => result.replace(pattern, " "), text);
    return settings.store.requireLatinLetters
        ? /[a-z]/i.test(stripped)
        : /\p{L}/u.test(stripped);
}

export function shouldAutoTranslate(message: Message) {
    if (!message?.id || !message.author) return false;
    if (message.author.id === UserStore.getCurrentUser()?.id) return false;

    const channel = ChannelStore.getChannel(message.channel_id);
    const isEnabled = channel?.guild_id
        ? isGuildEnabled(channel.guild_id)
        : isDmChannelEnabled(message.channel_id);
    if (!isEnabled) return false;

    const windowHours = Number(settings.store.autoTranslateWindowHours);
    if (windowHours > 0 && Date.now() - getSnowflakeTimestamp(message.id) > windowHours * 3_600_000)
        return false;

    return hasTranslatableText(getMessageText(message));
}

export function requestTranslation(message: Message, force = false) {
    const source = getMessageText(message);
    if (!source.trim()) return;

    const current = entries.get(message.id);
    if (!force && current && (current.status === "hidden" || current.source === source)) return;

    const entry: TranslationEntry = { status: "pending", source };
    setEntry(message.id, entry);

    enqueue({ message, source, entry, single: false });
}

export function hideTranslation(messageId: string) {
    setEntry(messageId, { status: "hidden", source: entries.get(messageId)?.source ?? "" });
}

function isCurrent(item: QueueItem) {
    return entries.get(item.message.id) === item.entry;
}

function completeItem(item: QueueItem, text: string | null) {
    if (!isCurrent(item)) return;

    setEntry(item.message.id, text == null
        ? { status: "skipped", source: item.source }
        : { status: "done", source: item.source, text });
}

function failItem(item: QueueItem, error: unknown) {
    if (!isCurrent(item)) return;

    logger.error("Failed to translate message", item.message.id, error);
    setEntry(item.message.id, {
        status: "error",
        source: item.source,
        error: error instanceof Error ? error.message : String(error)
    });
}

/** Queues a message and waits briefly so that messages rendered together can share one request. */
function enqueue(item: QueueItem) {
    queue.push(item);
    if (isPumpScheduled) return;

    isPumpScheduled = true;
    setTimeout(() => {
        isPumpScheduled = false;
        pumpQueue();
    }, BATCH_COLLECT_DELAY_MS);
}

/**
 * Takes the most recently queued message and up to the configured batch size of other queued
 * messages from the same channel, sorted from oldest to newest.
 */
function takeBatch() {
    const first = queue.pop()!;
    const batch = [first];
    if (first.single) return batch;

    const limit = Math.max(1, Math.round(settings.store.batchSize));
    let sourceLength = first.source.length;

    for (let i = queue.length - 1; i >= 0 && batch.length < limit; i--) {
        const item = queue[i];
        if (item.single || item.message.channel_id !== first.message.channel_id || !isCurrent(item)) continue;
        if (sourceLength + item.source.length > MAX_BATCH_SOURCE_LENGTH) continue;

        sourceLength += item.source.length;
        batch.push(item);
        queue.splice(i, 1);
    }

    return batch.sort((a, b) => compareMessages(a.message, b.message));
}

function pumpQueue() {
    while (activeRequests < MAX_CONCURRENT_REQUESTS && queue.length) {
        const batch = takeBatch().filter(isCurrent);
        if (!batch.length) continue;

        activeRequests++;
        runBatch(batch).finally(() => {
            activeRequests--;
            pumpQueue();
        });
    }
}

async function runBatch(batch: QueueItem[]) {
    if (batch.length === 1) {
        const [item] = batch;
        try {
            completeItem(item, await translateMessage(item.message, item.source));
        } catch (e) {
            failItem(item, e);
        }
        return;
    }

    let results: Map<string, string | null>;
    try {
        results = await translateBatch(batch);
    } catch (e) {
        batch.forEach(item => failItem(item, e));
        return;
    }

    for (const item of batch) {
        if (results.has(item.message.id)) completeItem(item, results.get(item.message.id)!);
        else if (isCurrent(item)) queue.push({ ...item, single: true });
    }
}

function getDisplayName(message: Message, guildId: string | undefined) {
    const { author } = message;
    return (guildId && GuildMemberStore.getNick(guildId, author.id)) || author.globalName || author.username;
}

function getUserName(userId: string, guildId: string | undefined) {
    const user = UserStore.getUser(userId);
    return (guildId && GuildMemberStore.getNick(guildId, userId)) || user?.globalName || user?.username || "unknown";
}

function toReadableText(text: string, guildId: string | undefined) {
    const readable = text
        .replace(/<@!?(\d+)>/g, (_, id: string) => `@${getUserName(id, guildId)}`)
        .replace(/<#(\d+)>/g, (_, id: string) => `#${ChannelStore.getChannel(id)?.name ?? "channel"}`)
        .replace(/<a?:(\w+):\d+>/g, ":$1:")
        .replace(/\s*\n\s*/g, " ")
        .trim();

    return readable.length > MAX_CONTEXT_MESSAGE_LENGTH
        ? readable.slice(0, MAX_CONTEXT_MESSAGE_LENGTH) + "..."
        : readable;
}

function toContextLine(message: Message, guildId: string | undefined) {
    return `${getDisplayName(message, guildId)}: ${toReadableText(getMessageText(message), guildId)}`;
}

function toAttributeValue(text: string) {
    return text.replace(/"/g, "'");
}

function getLoadedMessages(channelId: string) {
    return (MessageStore.getMessages(channelId)?._array ?? [])
        .filter(m => m.author && getMessageText(m).trim());
}

function getContextMessages(message: Message, limit: number) {
    if (limit <= 0) return [];

    return getLoadedMessages(message.channel_id)
        .filter(m => isOlderSnowflake(m.id, message.id))
        .slice(-limit);
}

function getReferencedMessage(message: Message) {
    const reference = message.messageReference;
    if (!reference?.message_id) return undefined;
    return MessageStore.getMessage(reference.channel_id ?? message.channel_id, reference.message_id);
}

function getTargetLanguage() {
    return settings.store.targetLanguage.trim() || "Korean";
}

function buildSystemContent(language: string, outputLines: string[], contextLines: string[]) {
    const lines = [
        `You translate Discord chat messages into ${language}.`,
        ...outputLines,
        "Keep Discord markdown, line breaks, mentions such as <@123>, <#123>, and <@&123>, custom emoji such as <:name:123>, timestamps such as <t:123>, URLs, and code blocks exactly as they are.",
        "Match the tone of the original. Casual chat stays casual, and slang or abbreviations become natural equivalents rather than literal translations.",
        ...contextLines
    ];

    const customInstructions = settings.store.customInstructions.trim();
    if (customInstructions)
        lines.push("", "Additional instructions:", customInstructions);

    return lines.join("\n");
}

function buildRequestMessages(message: Message, source: string) {
    const guildId = ChannelStore.getChannel(message.channel_id)?.guild_id;
    const language = getTargetLanguage();

    const systemContent = buildSystemContent(
        language,
        ["Reply with only the translation of the text inside <message>. Do not add quotes, notes, romanization, or explanations."],
        [
            "Use <context> and <reply_to> only to understand references, abbreviations, and who is talking to whom. Never translate them.",
            `If the text inside <message> is already written in ${language}, or contains nothing that needs translation, reply with exactly ${NO_TRANSLATION_MARKER}.`
        ]
    );

    const userLines: string[] = [];

    const context = getContextMessages(message, Math.round(settings.store.contextMessages));
    if (context.length) {
        userLines.push("<context>");
        for (const contextMessage of context)
            userLines.push(toContextLine(contextMessage, guildId));
        userLines.push("</context>", "");
    }

    const referenced = getReferencedMessage(message);
    if (referenced?.author)
        userLines.push("<reply_to>", toContextLine(referenced, guildId), "</reply_to>", "");

    userLines.push(
        `<message author="${toAttributeValue(getDisplayName(message, guildId))}">`,
        source,
        "</message>"
    );

    return [
        { role: "system", content: systemContent },
        { role: "user", content: userLines.join("\n") }
    ];
}

/**
 * Builds one chronological transcript in which the messages to translate are wrapped in numbered
 * <message> elements and the surrounding messages are plain context lines.
 */
function buildBatchRequestMessages(batch: QueueItem[]) {
    const { channel_id: channelId } = batch[0].message;
    const guildId = ChannelStore.getChannel(channelId)?.guild_id;
    const language = getTargetLanguage();

    const systemContent = buildSystemContent(
        language,
        [
            "The user content is a chat transcript inside <conversation>, in chronological order. Lines in the form \"name: text\" are context. The messages to translate are wrapped in <message id=\"...\"> elements.",
            "Translate the text inside each <message> element on its own.",
            "Reply with only a JSON object in the form {\"translations\":[{\"id\":\"1\",\"text\":\"...\"}]}, with one entry for every <message> element in the same order. Do not wrap it in a code block, and do not add notes, romanization, or explanations."
        ],
        [
            "Use the context lines and <reply_to> only to understand references, abbreviations, and who is talking to whom. Never translate them.",
            `If the text inside a <message> element is already written in ${language}, or contains nothing that needs translation, set its text to exactly ${NO_TRANSLATION_MARKER}.`
        ]
    );

    const batchIndexes = new Map(batch.map((item, index) => [item.message.id, index]));
    const first = batch[0].message;
    const last = batch[batch.length - 1].message;
    const loaded = getLoadedMessages(channelId).filter(m => !batchIndexes.has(m.id));

    const contextLimit = Math.round(settings.store.contextMessages);
    const before = contextLimit > 0
        ? loaded.filter(m => isOlderSnowflake(m.id, first.id)).slice(-contextLimit)
        : [];
    const between = loaded
        .filter(m => isOlderSnowflake(first.id, m.id) && isOlderSnowflake(m.id, last.id))
        .slice(-MAX_INTERLEAVED_CONTEXT_MESSAGES);

    const transcript = [...before, ...between, ...batch.map(item => item.message)].sort(compareMessages);

    const userLines = ["<conversation>"];
    for (const message of transcript) {
        const index = batchIndexes.get(message.id);
        if (index == null) {
            userLines.push(toContextLine(message, guildId));
            continue;
        }

        const referenced = getReferencedMessage(message);
        if (referenced?.author)
            userLines.push(`<reply_to>${toContextLine(referenced, guildId)}</reply_to>`);

        userLines.push(
            `<message id="${index + 1}" author="${toAttributeValue(getDisplayName(message, guildId))}">`,
            batch[index].source,
            "</message>"
        );
    }
    userLines.push("</conversation>");

    return [
        { role: "system", content: systemContent },
        { role: "user", content: userLines.join("\n") }
    ];
}

function getChatCompletionsUrl(endpoint: string) {
    const trimmed = endpoint.trim().replace(/\/+$/, "");
    return /\/chat\/completions$/i.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
}

function describeError(status: number, data: string) {
    if (status === -1) return `API 서버에 연결하지 못했습니다. (${data})`;

    let detail = data.slice(0, 300);
    try {
        detail = JSON.parse(data)?.error?.message ?? detail;
    } catch { }

    switch (status) {
        case 401:
        case 403:
            return `API 키를 확인해 주세요. (${status}: ${detail})`;
        case 404:
            return `엔드포인트 주소나 모델 이름을 확인해 주세요. (${status}: ${detail})`;
        case 429:
            return `요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요. (${detail})`;
        default:
            return `${status}: ${detail}`;
    }
}

async function postChatCompletion(url: string, apiKey: string, body: string): Promise<{ status: number; data: string; }> {
    if (!IS_WEB) return Native.requestChatCompletion(url, apiKey, body);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const vencordMobile = (window as any).VencordMobile;
    if (typeof vencordMobile?.nativeFetch === "function")
        return vencordMobile.nativeFetch(url, { method: "POST", headers, body });

    try {
        const res = await fetch(url, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(WEB_REQUEST_TIMEOUT_MS)
        });

        return { status: res.status, data: await res.text() };
    } catch (e) {
        return { status: -1, data: String(e) };
    }
}

function readCompletionText(data: string) {
    const content = JSON.parse(data)?.choices?.[0]?.message?.content;

    if (typeof content === "string") return content;
    if (Array.isArray(content))
        return content.map(part => typeof part === "string" ? part : part?.text ?? "").join("");

    return "";
}

async function requestCompletion(messages: { role: string; content: string; }[]) {
    const { endpoint, apiKey, model, reasoningEffort } = settings.store;

    if (!endpoint.trim()) throw new Error("API 엔드포인트를 설정해 주세요.");
    if (!model.trim()) throw new Error("모델 이름을 설정해 주세요.");

    const body: Record<string, unknown> = {
        model: model.trim(),
        messages
    };

    if (reasoningEffort && reasoningEffort !== REASONING_EFFORT_UNSET)
        body.reasoning_effort = reasoningEffort;

    const { status, data } = await postChatCompletion(
        getChatCompletionsUrl(endpoint),
        apiKey.trim(),
        JSON.stringify(body)
    );

    if (status < 200 || status >= 300) throw new Error(describeError(status, data));

    let text: string;
    try {
        text = readCompletionText(data).trim();
    } catch {
        throw new Error("API 응답을 해석하지 못했습니다.");
    }

    if (!text) throw new Error("모델이 빈 응답을 보냈습니다.");
    return text;
}

/** Returns null when the message does not need a translation. */
function normalizeTranslation(text: string, source: string) {
    return text.includes(NO_TRANSLATION_MARKER) || text === source.trim() ? null : text;
}

async function translateMessage(message: Message, source: string): Promise<string | null> {
    const text = await requestCompletion(buildRequestMessages(message, source));
    return normalizeTranslation(text, source);
}

/** Reads the batch response as a map from <message> id to translated text. Malformed responses yield an empty map. */
function parseBatchResponse(content: string) {
    const translations = new Map<string, string>();

    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start === -1 || end <= start) return translations;

    let parsed: any;
    try {
        parsed = JSON.parse(content.slice(start, end + 1));
    } catch {
        return translations;
    }

    if (!Array.isArray(parsed?.translations)) return translations;

    for (const translation of parsed.translations) {
        if (translation?.id != null && typeof translation.text === "string" && translation.text.trim())
            translations.set(String(translation.id), translation.text.trim());
    }

    return translations;
}

/**
 * Translates several messages of one channel in a single request. Messages missing from the
 * response are left out of the returned map.
 */
async function translateBatch(batch: QueueItem[]) {
    const content = await requestCompletion(buildBatchRequestMessages(batch));
    const translations = parseBatchResponse(content);

    const results = new Map<string, string | null>();
    batch.forEach((item, index) => {
        const text = translations.get(String(index + 1));
        if (text != null) results.set(item.message.id, normalizeTranslation(text, item.source));
    });

    return results;
}
