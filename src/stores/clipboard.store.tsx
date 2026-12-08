import { captureException } from "@sentry/react-native";
import { solNative } from "lib/SolNative";
import MiniSearch from "minisearch";
import { makeAutoObservable, reaction, runInAction } from "mobx";
import { Clipboard, type EmitterSubscription } from "react-native";
import type { IRootStore } from "store";
import { readPersistedStore, writePersistedStore } from "./persisted-config";
import { Widget } from "./ui.store";

const MAX_ITEMS = 1000;
const HISTORY_KEY = "@sol.clipboard_history_v2";
const MANAGED_PASTEBOARD_PATH = `/Users/${solNative.userName()}/.config/sol/images_pasteboard`;

export type ClipboardStore = ReturnType<typeof createClipboardStore>;

export type PasteItem = {
	id: number;
	text: string;
	url?: string | null;
	bundle?: string | null;
	source?: "sol";
	starred?: boolean;
	datetime: number; // Unix timestamp when copied
};

// Coarse relevance tier so the recency boost can only reorder items of
// comparable match quality, not let a fuzzy hit outrank a direct match.
const getMatchTier = (item: PasteItem, query: string) => {
	const text = item.text.toLowerCase();
	if (text.startsWith(query)) return 0;
	if (!text.includes(query)) return 3;
	return text.split(/\s+/).some((word) => word.startsWith(query)) ? 1 : 2;
};

function parseHistory(entry: string | null): PasteItem[] {
	if (entry === null) return [];
	const items: unknown = JSON.parse(entry);
	if (!Array.isArray(items)) throw new Error("Invalid clipboard history");
	return items.flatMap((item) => {
		if (!Number.isSafeInteger(item?.id) || typeof item.text !== "string")
			return [];
		return [
			{
				id: item.id,
				text: item.text,
				url: typeof item.url === "string" ? item.url : undefined,
				bundle: typeof item.bundle === "string" ? item.bundle : undefined,
				source: item.source === "sol" ? "sol" : undefined,
				starred: item.starred === true || undefined,
				datetime: Number.isFinite(item.datetime) ? item.datetime : item.id,
			},
		];
	});
}

function isManagedPasteboardPath(path: string) {
	const prefix = `${MANAGED_PASTEBOARD_PATH}/`;
	if (!path.startsWith(prefix)) return false;
	const name = path.slice(prefix.length);
	return !!name && name !== "." && name !== ".." && !name.includes("/");
}

function removeManagedFile(path: string | null | undefined) {
	if (!path || !isManagedPasteboardPath(path)) return;

	try {
		if (solNative.exists(path)) solNative.del(path);
	} catch (e) {
		captureException(e);
	}
}

function listManagedFiles() {
	try {
		if (solNative.exists(MANAGED_PASTEBOARD_PATH))
			return solNative
				.ls(MANAGED_PASTEBOARD_PATH)
				.map((name) => `${MANAGED_PASTEBOARD_PATH}/${name}`);
	} catch (e) {
		captureException(e);
	}
	return [];
}

export const createClipboardStore = (root: IRootStore) => {
	let onTextCopiedListener: EmitterSubscription | undefined;
	let onFileCopiedListener: EmitterSubscription | undefined;
	let stopPersisting: (() => void) | undefined;
	let disposed = false;
	let saveHistoryChanged = false;
	let historyReadInProgress = false;
	let historyWriteFailed = false;
	let lastRequestedHistory: string | undefined;
	const minisearch = new MiniSearch({
		fields: ["text"],
		storeFields: ["datetime"],
	});
	let lastId = 0;
	const nextId = () => {
		lastId = Math.max(Date.now(), lastId + 1);
		while (minisearch.has(lastId)) lastId++;
		return lastId;
	};
	const store = makeAutoObservable({
		deleteItem: (index: number) => {
			const item = store.items[index];
			if (!item || item.starred) return;
			store.drafts.delete(item.id);
			minisearch.discard(item.id);
			store.items.splice(index, 1);
			removeManagedFile(item.url);
		},
		deleteAllItems: () => {
			store.endSession();
			for (const item of store.items) {
				if (!item.starred) removeManagedFile(item.url);
			}
			store.items = store.items.filter((item: PasteItem) => item.starred);
			minisearch.removeAll();
			minisearch.addAll(store.items);
		},
		toggleStar: (id: number) => {
			const item = store.itemsById.get(id);
			if (!item) return;
			if (!item.starred && item.url && !isManagedPasteboardPath(item.url)) {
				const name = item.url.slice(item.url.lastIndexOf("/") + 1);
				const destination = `${MANAGED_PASTEBOARD_PATH}/${item.id}-${name}`;
				try {
					if (!solNative.exists(MANAGED_PASTEBOARD_PATH))
						solNative.mkdir(MANAGED_PASTEBOARD_PATH);
					solNative.cp(item.url, destination);
					item.url = destination;
				} catch {
					solNative.showToast("Could not save this clipboard file", "error");
					return;
				}
			}
			item.starred = !item.starred;
			if (!item.starred) store.enforceHistoryLimit();
		},
		starredOnly: false,
		toggleStarredOnly: () => {
			store.starredOnly = !store.starredOnly;
			store.selectItem(null);
			store.focusSearch();
		},
		// Session-only state. Original items are never edited or used as drafts.
		selectedId: null as number | null,
		drafts: new Map<number, string>(),
		selection: { start: 0, end: 0 },
		selectionItemId: null as number | null,
		previewFocused: false,
		focusTarget: "search" as "search" | "preview",
		focusRequest: 0,
		navigationRequest: 0,
		get itemsById(): Map<number, PasteItem> {
			return new Map(store.items.map((item: PasteItem) => [item.id, item]));
		},
		get selectedIndex(): number {
			if (store.selectedId === null) return 0;
			const index = store.clipboardItems.findIndex(
				(item: PasteItem) => item.id === store.selectedId,
			);
			return Math.max(0, index);
		},
		get currentItem(): PasteItem | undefined {
			return store.clipboardItems[store.selectedIndex];
		},
		get previewText(): string {
			const item = store.currentItem;
			return item ? (store.drafts.get(item.id) ?? item.text) : "";
		},
		get isEditing(): boolean {
			return !!store.currentItem && store.drafts.has(store.currentItem.id);
		},
		get hasSelection(): boolean {
			return (
				store.selectionItemId === store.currentItem?.id &&
				store.selection.end > store.selection.start
			);
		},
		get actionText(): string | undefined {
			if (!store.currentItem || store.currentItem.url) return undefined;
			return store.hasSelection
				? store.previewText.slice(store.selection.start, store.selection.end)
				: store.previewText;
		},
		selectItem: (id: number | null) => {
			store.selectedId = id;
			store.clearSelection();
		},
		moveSelection: (delta: number) => {
			const items = store.clipboardItems;
			const index = Math.max(
				0,
				Math.min(items.length - 1, store.selectedIndex + delta),
			);
			store.selectItem(items[index]?.id ?? null);
			if (items.length) store.navigationRequest++;
		},
		clearSelection: () => {
			store.selection = { start: 0, end: 0 };
			store.selectionItemId = null;
		},
		setSelection: (id: number, selection: { start: number; end: number }) => {
			if (id !== store.currentItem?.id || !store.previewFocused) return;
			const { start, end } = selection;
			if (
				!Number.isInteger(start) ||
				!Number.isInteger(end) ||
				start < 0 ||
				end < start ||
				end > store.previewText.length
			)
				return;
			store.selection = { start, end };
			store.selectionItemId = id;
		},
		setPreviewFocused: (focused: boolean) => {
			if (store.previewFocused === focused) return;
			store.previewFocused = focused;
			if (focused) {
				// Pin the displayed item before a copy can prepend a new entry.
				store.selectedId = store.currentItem?.id ?? null;
				solNative.turnOffVerticalArrowsListeners();
				solNative.turnOffEnterListener();
			} else {
				solNative.turnOnVerticalArrowsListeners();
				solNative.turnOnEnterListener();
			}
		},
		focusSearch: () => {
			store.setPreviewFocused(false);
			store.clearSelection();
			store.focusTarget = "search";
			store.focusRequest++;
		},
		focusPreview: () => {
			if (!store.currentItem || store.currentItem.url) return;
			store.focusTarget = "preview";
			store.focusRequest++;
		},
		beginEditing: () => {
			const item = store.currentItem;
			if (!item || item.url) return;
			store.selectedId = item.id;
			if (!store.drafts.has(item.id)) store.drafts.set(item.id, item.text);
			store.focusPreview();
		},
		updateDraft: (id: number, text: string) => {
			if (id !== store.currentItem?.id || !store.drafts.has(id)) return;
			store.drafts.set(id, text);
			if (store.selection.end > text.length) store.clearSelection();
		},
		resetDraft: () => {
			if (store.currentItem) store.drafts.delete(store.currentItem.id);
			store.clearSelection();
			store.focusPreview();
		},
		copyText: (text?: string): void => {
			text ??= store.actionText;
			if (!text?.length) return;
			const selectedId = store.currentItem?.id ?? null;
			Clipboard.setString(text);
			store.selectedId = selectedId;
			store.onTextCopied({ text, bundle: null, source: "sol" });
			solNative.showToast("Copied to clipboard", "success");
		},
		pasteCurrent: (text?: string): void => {
			text ??= store.actionText;
			const item = store.currentItem;
			if (!item) return;
			if (item.url) {
				const index = store.items.findIndex(
					(entry: PasteItem) => entry.id === item.id,
				);
				if (index > 0) store.popToTop(index);
				if (/\.(png|jpe?g|tiff?)$/i.test(item.url))
					solNative.pasteImageToFrontmostApp(item.url);
				else solNative.pasteToFrontmostApp(item.text);
				return;
			}
			if (!text?.length) return;
			Clipboard.setString(text);
			store.onTextCopied({ text, bundle: null, source: "sol" });
			solNative.pasteToFrontmostApp(text);
		},
		deleteCurrent: () => {
			if (store.currentItem?.starred) return;
			const index = store.items.findIndex(
				(item: PasteItem) => item.id === store.currentItem?.id,
			);
			store.deleteItem(index);
			store.selectItem(null);
		},
		endSession: () => {
			store.setPreviewFocused(false);
			store.drafts.clear();
			store.selectItem(null);
			store.focusTarget = "search";
			store.starredOnly = false;
		},
		items: [] as PasteItem[],
		saveHistory: false,
		historyStatus: "loading" as "loading" | "ready" | "failed",
		get historyForStorage(): string {
			return JSON.stringify(
				store.items.filter(
					(item: PasteItem) => store.saveHistory || item.starred,
				),
			);
		},
		loadHistory: async (): Promise<void> => {
			if (disposed || historyReadInProgress) return;
			if (store.historyStatus === "ready") {
				if (historyWriteFailed) void persistHistory(store.historyForStorage);
				return;
			}
			historyReadInProgress = true;
			store.historyStatus = "loading";
			const previousFiles = listManagedFiles();
			try {
				const settings = await readPersistedStore<{ saveHistory?: boolean }>(
					"clipboard",
				);
				if (disposed) return;
				if (!saveHistoryChanged)
					runInAction(() => {
						store.saveHistory = settings?.saveHistory === true;
					});
				const entry = await solNative.securelyRetrieve(HISTORY_KEY);
				if (disposed) return;
				const savedItems = parseHistory(entry);
				runInAction(() => {
					const items = new Map(store.itemsById);
					const textItems = new Map(
						store.items
							.filter((item: PasteItem) => !item.url)
							.map((item: PasteItem) => [item.text, item] as const),
					);
					for (const item of savedItems) {
						if (!store.saveHistory && !item.starred) continue;
						const duplicate = item.url ? undefined : textItems.get(item.text);
						if (duplicate) {
							if (item.starred) duplicate.starred = true;
							continue;
						}
						while (items.has(item.id)) item.id = nextId();
						items.set(item.id, item);
						if (!item.url) textItems.set(item.text, item);
					}
					store.items = [...items.values()];
					minisearch.removeAll();
					minisearch.addAll(store.items);
					store.enforceHistoryLimit();
					store.historyStatus = "ready";
				});
				const referencedPaths = new Set(
					store.items.map((item: PasteItem) => item.url),
				);
				for (const path of previousFiles) {
					if (!referencedPaths.has(path)) removeManagedFile(path);
				}
				lastRequestedHistory = entry ?? "[]";
				stopPersisting = reaction(
					() => store.historyForStorage,
					(history) => {
						void persistHistory(history);
					},
					{ fireImmediately: true },
				);
			} catch {
				if (!disposed)
					runInAction(() => {
						store.historyStatus = "failed";
					});
			} finally {
				historyReadInProgress = false;
			}
		},
		onFileCopied: (obj: {
			text: string;
			url: string;
			bundle: string | null;
		}) => {
			const newItem: PasteItem = {
				id: nextId(),
				datetime: Date.now(),
				...obj,
			};

			store.items.unshift(newItem);
			minisearch.add(newItem);
			store.enforceHistoryLimit();
		},
		onTextCopied: (obj: {
			text: string;
			bundle: string | null;
			source?: "sol";
		}) => {
			if (!obj.text) {
				return;
			}

			const index = store.items.findIndex(
				(item: PasteItem) => !item.url && item.text === obj.text,
			);
			if (index !== -1) {
				if (index > 0) store.popToTop(index);
				return;
			}

			const newItem: PasteItem = { id: nextId(), datetime: Date.now(), ...obj };
			store.items.unshift(newItem);
			minisearch.add(newItem);
			store.enforceHistoryLimit();
		},
		get clipboardItems(): PasteItem[] {
			const starredOnly = store.starredOnly;
			const query = root.ui.query.trim().toLowerCase();

			if (!query || root.ui.focusedWidget !== Widget.CLIPBOARD) {
				return starredOnly
					? store.items.filter((item: PasteItem) => item.starred)
					: store.items.slice();
			}

			const now = Date.now();
			const itemsById = store.itemsById;
			const results = minisearch.search(query, {
				boostDocument: (_, __, storedFields) => {
					const hoursAgo = (now - Number(storedFields?.datetime)) / 3600000;
					if (hoursAgo < 1) return 1.2;
					if (hoursAgo < 24) return 1.1;
					return 1;
				},
				prefix: true,
				fuzzy: true,
			});
			const matches = results.flatMap(({ id, score }) => {
				const item = itemsById.get(id);
				if (!item || (starredOnly && !item.starred)) return [];
				return [{ item, score, tier: getMatchTier(item, query) }];
			});
			matches.sort(
				(left, right) => left.tier - right.tier || right.score - left.score,
			);
			return matches.map(({ item }) => item);
		},
		enforceHistoryLimit: () => {
			if (store.items.length <= MAX_ITEMS) return;
			let unstarred = 0;
			for (let index = 0; index < store.items.length; index++) {
				if (!store.items[index].starred && ++unstarred > MAX_ITEMS) {
					store.deleteItem(index);
					index--;
				}
			}
		},
		popToTop: (index: number) => {
			const newItems = [...store.items];
			const item = newItems.splice(index, 1);
			newItems.unshift(item[0]);
			store.items = newItems;
		},
		setSaveHistory: (v: boolean) => {
			saveHistoryChanged = true;
			store.saveHistory = v;
			if (!writePersistedStore("clipboard", { saveHistory: v }))
				console.warn("Could not persist clipboard settings");
		},
		cleanUp: () => {
			disposed = true;
			stopPersisting?.();
			store.endSession();
			onTextCopiedListener?.remove();
			onTextCopiedListener = undefined;
			onFileCopiedListener?.remove();
			onFileCopiedListener = undefined;
		},
	});

	onTextCopiedListener = solNative.addListener(
		"onTextCopied",
		store.onTextCopied,
	);
	onFileCopiedListener = solNative.addListener(
		"onFileCopied",
		store.onFileCopied,
	);

	const persistHistory = async (history: string) => {
		if (history === lastRequestedHistory) return;
		lastRequestedHistory = history;
		try {
			await solNative.securelyStore(HISTORY_KEY, history);
			historyWriteFailed = false;
		} catch {
			if (lastRequestedHistory === history) lastRequestedHistory = undefined;
			if (!disposed && !historyWriteFailed)
				solNative.showToast("Could not save clipboard history", "error");
			historyWriteFailed = true;
		}
	};

	void store.loadHistory();

	return store;
};
