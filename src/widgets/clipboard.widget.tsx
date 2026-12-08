import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { Assets } from "assets";
import clsx from "clsx";
import { FileIcon } from "components/FileIcon";
import { FocusableTextInput } from "components/FocusableTextInput";
import { Key } from "components/Key";
import { LoadingBar } from "components/LoadingBar";
import { MainInput } from "components/MainInput";
import { focusTextInput } from "lib/focusTextInput";
import { observer } from "mobx-react-lite";
import { type FC, useEffect, useRef } from "react";
import {
	Image,
	ScrollView,
	StyleSheet,
	Text,
	TouchableOpacity,
	type ViewStyle,
} from "react-native";
import { type TextInput, View } from "react-native-macos";
import { useStore } from "store";
import type { PasteItem } from "stores/clipboard.store";

interface Props {
	style?: ViewStyle;
	className?: string;
}

function isImageUrl(url: string | null | undefined) {
	if (!url) {
		return false;
	}
	return /\.(png|jpe?g|tiff?)$/i.test(url);
}

const LIST_WIDTH = 256;
const ROW_HEIGHT = 36;
const getRowHeight = () => ROW_HEIGHT;
const getItemKey = (item: PasteItem) => String(item.id);

function toFileUri(path: string) {
	return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

function appPath(bundle: string | null | undefined) {
	if (!bundle?.startsWith("file://")) return bundle;
	const path = bundle.slice(7);
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

const RenderItem = observer(
	({ item, index }: { item: PasteItem; index: number }) => {
		const { clipboard, ui } = useStore();
		const isActive = index === clipboard.selectedIndex;
		const label = item.text.trimStart().slice(0, 256);
		const bundle = appPath(item.bundle);
		return (
			<View
				style={STYLES.row}
				className={clsx("flex-row items-center rounded", {
					"bg-accent": isActive,
				})}
			>
				<View
					className="flex-1 min-w-0"
					onDoubleClick={() => {
						clipboard.selectItem(item.id);
						clipboard.pasteCurrent();
					}}
				>
					<TouchableOpacity
						accessibilityRole="button"
						accessibilityLabel={label}
						accessibilityState={{ selected: isActive }}
						onPress={() => {
							clipboard.selectItem(item.id);
							clipboard.focusSearch();
						}}
						className="h-9 flex-row items-center gap-2 pl-2 overflow-hidden"
					>
						{bundle && item.source !== "sol" && !isImageUrl(item.url) ? (
							<FileIcon url={bundle} className="h-5 w-5" />
						) : (
							<Image
								source={
									item.source === "sol"
										? ui.isDarkMode
											? Assets.logoMinimal
											: Assets.logoMinimalWhite
										: Assets.DocumentIcon
								}
								className="h-5 w-5"
								resizeMode="contain"
							/>
						)}
						<Text
							className={clsx("text-xs text flex-1 min-w-0", {
								"text-white": isActive,
							})}
							numberOfLines={1}
						>
							{label}
						</Text>
						{clipboard.drafts.has(item.id) && (
							<Text
								className={clsx(
									"text-[11px]",
									isActive ? "text-white/70" : "darker-text",
								)}
							>
								Draft
							</Text>
						)}
					</TouchableOpacity>
				</View>
				<TouchableOpacity
					accessibilityRole="button"
					accessibilityLabel={
						item.starred ? `Unstar ${label}` : `Star ${label}`
					}
					accessibilityState={{ selected: !!item.starred }}
					className="w-8 h-9 items-center justify-center"
					onPress={() => clipboard.toggleStar(item.id)}
				>
					<Text
						className={clsx(
							"text-base",
							item.starred
								? "text-amber-400"
								: isActive
									? "text-white"
									: "darker-text",
						)}
					>
						{item.starred ? "★" : "☆"}
					</Text>
				</TouchableOpacity>
			</View>
		);
	},
);

const TextPreview = observer(({ item }: { item: PasteItem }) => {
	const { clipboard } = useStore();
	const inputRef = useRef<TextInput>(null);
	const request = clipboard.focusRequest;
	useEffect(() => {
		if (request > 0 && clipboard.focusTarget === "preview")
			focusTextInput(inputRef.current);
	}, [request, clipboard]);

	return (
		<View
			className={clsx(
				"flex-1 rounded-lg overflow-hidden bg-white dark:bg-black/20 border",
				{
					"border-accent/50": clipboard.previewFocused,
					"border-transparent": !clipboard.previewFocused,
				},
			)}
		>
			<FocusableTextInput
				ref={inputRef}
				accessibilityLabel={
					clipboard.isEditing
						? "Temporary clipboard copy"
						: "Clipboard text, read only"
				}
				value={clipboard.previewText}
				editable={clipboard.isEditing}
				multiline
				scrollEnabled
				submitBehavior="newline"
				autoCorrect={false}
				spellCheck={false}
				autoCapitalize="none"
				enableFocusRing={false}
				mouseDownCanMoveWindow={false}
				className="flex-1 p-3 text-sm text"
				onFocus={() => clipboard.setPreviewFocused(true)}
				onBlur={() => clipboard.setPreviewFocused(false)}
				onChangeText={(text) => clipboard.updateDraft(item.id, text)}
				onSelectionChange={({ nativeEvent }) =>
					clipboard.setSelection(item.id, nativeEvent.selection)
				}
				keyDownEvents={[
					{ key: "Enter", metaKey: true },
					{ key: "c", metaKey: true },
				]}
				onKeyDown={({ nativeEvent }) => {
					if (!nativeEvent.metaKey) return;
					if (nativeEvent.key === "Enter") clipboard.pasteCurrent();
					if (nativeEvent.key.toLowerCase() === "c" && clipboard.hasSelection)
						clipboard.copyText();
				}}
			/>
		</View>
	);
});

export const ClipboardWidget: FC<Props> = observer(() => {
	const store = useStore();
	const { clipboard } = store;
	const data = clipboard.clipboardItems;
	const { starredOnly, historyStatus, navigationRequest } = clipboard;
	const query = store.ui.query;
	const item = clipboard.currentItem;
	const listRef = useRef<LegendListRef | null>(null);

	useEffect(() => {
		void clipboard.loadHistory();
		return () => clipboard.endSession();
	}, [clipboard]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Scroll to the top when the query or filter changes.
	useEffect(() => {
		void listRef.current?.scrollToOffset({ offset: 0, animated: false });
	}, [query, starredOnly]);
	useEffect(() => {
		if (navigationRequest > 0 && clipboard.currentItem)
			void listRef.current?.scrollIndexIntoView({
				index: clipboard.selectedIndex,
				animated: false,
			});
	}, [clipboard, navigationRequest]);

	const suffix = clipboard.hasSelection ? " Selection" : "";
	const canCopy = (clipboard.actionText?.length ?? 0) > 0;

	return (
		<View className="flex-1">
			<View className="flex-row items-center px-3 gap-2">
				<MainInput placeholder="Search Pasteboard..." showBackButton />
				{historyStatus === "failed" && (
					<TouchableOpacity
						accessibilityRole="button"
						className="px-2 py-1"
						onPress={clipboard.loadHistory}
					>
						<Text className="text-xs text">Retry History</Text>
					</TouchableOpacity>
				)}
				<TouchableOpacity
					accessibilityRole="button"
					accessibilityLabel="Show only starred clipboard items"
					accessibilityState={{ selected: starredOnly }}
					className={clsx("flex-row items-center gap-1 px-2 py-1 rounded", {
						"bg-accent": starredOnly,
					})}
					onPress={clipboard.toggleStarredOnly}
				>
					<Text
						className={clsx("text-xs", starredOnly ? "text-white" : "text")}
					>
						{starredOnly ? "★ Starred" : "☆ Starred"}
					</Text>
				</TouchableOpacity>
			</View>
			<LoadingBar />
			<View className="flex-1 flex-row">
				<View style={STYLES.listPane}>
					<LegendList
						data={data}
						keyExtractor={getItemKey}
						getFixedItemSize={getRowHeight}
						drawDistance={640}
						showsHorizontalScrollIndicator={false}
						style={{ flex: 1 }}
						contentContainerStyle={STYLES.contentContainer}
						ref={listRef}
						recycleItems
						ListEmptyComponent={
							<View className="flex-1 justify-center items-center">
								<Text className="text-xs darker-text text-center px-2">
									{historyStatus === "loading"
										? "Loading clipboard history…"
										: historyStatus === "failed"
											? "Could not load clipboard history"
											: query.trim()
												? "No matching items"
												: starredOnly
													? "No starred items yet"
													: "No clipboard items yet"}
								</Text>
							</View>
						}
						renderItem={RenderItem}
					/>
				</View>
				<View className="flex-1 min-w-0 px-3 py-2">
					{item &&
						(!item.url ? (
							<TextPreview key={item.id} item={item} />
						) : (
							<ScrollView
								className="dark:bg-black/20 bg-white rounded-lg flex-1"
								contentContainerStyle={{ padding: 12 }}
							>
								{isImageUrl(item.url) ? (
									<View className="flex-1 items-center justify-center">
										<Image
											source={{ uri: toFileUri(item.url) }}
											style={{ width: "100%", height: 360 }}
											resizeMode="contain"
										/>
									</View>
								) : (
									<View className="flex-1 w-full items-center justify-center">
										<FileIcon
											url={item.url}
											className="h-20 w-20"
										/>
										<Text className="font-mono">{item.text}</Text>
									</View>
								)}
							</ScrollView>
						))}
				</View>
			</View>
			<View className="py-2 px-4 flex-row items-center justify-end gap-3 subBg border-t border-color">
				{clipboard.isEditing ? (
					<Text
						className="text-xs darker-text"
						accessibilityLabel="Temporary copy. Original history unchanged."
					>
						Temporary copy
					</Text>
				) : !clipboard.previewFocused && item && !item.starred ? (
					<TouchableOpacity
						accessibilityRole="button"
						onPress={clipboard.deleteCurrent}
						className="flex-row items-center gap-1"
					>
						<Text className="text-xs darker-text mr-1">Delete Item</Text>
						<Key symbol="⇧" />
						<Key symbol="⌫" />
					</TouchableOpacity>
				) : null}
				<View className="flex-1" />
				{item && !item.url && (
					<TouchableOpacity
						accessibilityRole="button"
						accessibilityLabel={
							clipboard.isEditing
								? "Discard temporary edits"
								: "Edit a temporary copy"
						}
						onPress={() =>
							clipboard.isEditing
								? clipboard.resetDraft()
								: clipboard.beginEditing()
						}
						className="flex-row items-center gap-1 px-2 py-1 rounded"
					>
						<Text className="text-xs darker-text mr-1">
							{clipboard.isEditing ? "Reset" : "Edit Copy"}
						</Text>
						{!clipboard.isEditing && (
							<>
								<Key symbol="⌘" />
								<Key symbol="E" />
							</>
						)}
					</TouchableOpacity>
				)}
				{item && !item.url && (
					<TouchableOpacity
						accessibilityRole="button"
						accessibilityLabel={`Copy${suffix || " whole text"}`}
						disabled={!canCopy}
						onPress={() => clipboard.copyText()}
						className={clsx("px-2 py-1 rounded", { "opacity-40": !canCopy })}
					>
						<Text className="text-xs text">Copy{suffix}</Text>
					</TouchableOpacity>
				)}
				<TouchableOpacity
					accessibilityRole="button"
					accessibilityLabel={`Paste${suffix || " whole item"}`}
					disabled={!item || (!item.url && !canCopy)}
					onPress={() => clipboard.pasteCurrent()}
					className={clsx("flex-row items-center gap-1 px-2 py-1 rounded", {
						"opacity-40": !item || (!item.url && !canCopy),
					})}
				>
					<Text className="text-xs text mr-1">Paste{suffix}</Text>
					{clipboard.previewFocused && <Key symbol="⌘" />}
					<Key symbol="⏎" primary />
				</TouchableOpacity>
			</View>
		</View>
	);
});

const STYLES = StyleSheet.create({
	listPane: { width: LIST_WIDTH, overflow: "hidden" },
	row: { width: LIST_WIDTH - 24, height: ROW_HEIGHT },
	contentContainer: { flexGrow: 1, paddingVertical: 6, paddingLeft: 8 },
});
