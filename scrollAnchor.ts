/*
 * AITranslate, a Vencord plugin
 * Copyright (c) 2026 Howon Lee
 * SPDX-License-Identifier: MIT
 */

const BOTTOM_THRESHOLD_PX = 2;

export interface ScrollSnapshot {
    scroller: HTMLElement;
    anchor: HTMLElement;
    anchorTop: number;
    wasAtBottom: boolean;
}

function findScroller(element: HTMLElement) {
    for (let node = element.parentElement; node; node = node.parentElement) {
        const { overflowY } = getComputedStyle(node);
        if (overflowY === "auto" || overflowY === "scroll") return node;
    }

    return null;
}

function findFirstVisibleMessage(scroller: HTMLElement, scrollerTop: number) {
    const items = scroller.querySelectorAll<HTMLElement>("li[id^='chat-messages-']");
    for (const item of items)
        if (item.getBoundingClientRect().bottom > scrollerTop) return item;

    return null;
}

/**
 * Records the scroll state of the chat list that contains the message, before the message's
 * height changes. Returns null when the change cannot move the visible messages.
 */
export function captureScrollPosition(channelId: string, messageId: string): ScrollSnapshot | null {
    const element = document.getElementById(`chat-messages-${channelId}-${messageId}`);
    if (!element) return null;

    const scroller = findScroller(element);
    if (!scroller) return null;

    const wasAtBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= BOTTOM_THRESHOLD_PX;
    const scrollerTop = scroller.getBoundingClientRect().top;

    // A message that is visible or below the viewport only pushes content further down.
    if (!wasAtBottom && element.getBoundingClientRect().bottom > scrollerTop) return null;

    const anchor = findFirstVisibleMessage(scroller, scrollerTop) ?? element;

    return {
        scroller,
        anchor,
        anchorTop: anchor.getBoundingClientRect().top,
        wasAtBottom
    };
}

/**
 * Keeps the chat list at the bottom if it was there, and otherwise scrolls it so that the first
 * visible message stays where it was when the snapshot was taken.
 */
export function restoreScrollPosition({ scroller, anchor, anchorTop, wasAtBottom }: ScrollSnapshot) {
    if (!scroller.isConnected) return;

    if (wasAtBottom) {
        scroller.scrollTop = scroller.scrollHeight;
        return;
    }

    if (!anchor.isConnected) return;

    const shift = anchor.getBoundingClientRect().top - anchorTop;
    if (Math.abs(shift) >= 0.5) scroller.scrollTop += shift;
}
