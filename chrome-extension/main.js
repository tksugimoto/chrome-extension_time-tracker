/* global chrome */
/* global React, ReactDOM */
import {
	startOfDate,
	monthRangeOf,
	dayOf,
	TimeRecord,
	Formats,
	todoKeyOf,
	addRecordsToTodoWorkTimes,
	sumWorkTimeSecondsBy,
	calculateRemainingTime,
	escapeCharacterClassMetaChar,
	createDebouncedWriter,
	swapped,
	is勤務外,
	typesToNamesWithCurrent,
} from './utils.js';
import {loadRecords, markUnsaved, planRecordSave} from './record-storage.js';

/** @typedef {import('./utils.js').Todo} Todo */
/** @typedef {import('./utils.js').WorkTimeTree} WorkTimeTree */

const {
	createElement,
	useState,
	useCallback,
	useRef,
	useEffect,
	useMemo,
	useReducer,
	useSyncExternalStore,
	memo,
} = React;


const domParser = new DOMParser();

/**
 *
 * @param {DataTransfer} clipboardData
 * @returns {Promise<{
 *   text: string,
 *   url?: string,
 * }> | null}
 */
export const readClipboardData = clipboardData => {
	const items = Array.from(clipboardData.items);
	const plain = items.find(item => item.type === 'text/plain');
	if (!plain) return null;
	const html = items.find(item => item.type === 'text/html');
	return Promise.all([
		html && new Promise(r => html.getAsString(r)),
		new Promise(r => plain.getAsString(r)),
	]).then(([htmlString, plainString]) => {
		if (!htmlString) return({text: plainString});
		const doc = domParser.parseFromString(htmlString, 'text/html');
		const links = doc.querySelectorAll('a');
		if (links.length === 1) {
			const link = links[0];
			const text = link.innerText;
			const url = link.href;
			return ({text, url});
		} else {
			return({text: plainString});
		}
	});
};

// バックアップから復元されたら、古いデータで上書きしないよう読み込み直す (import.js から送られる)
// 復元したデータを、まだ反映していない入力 (LazyInput) で上書きしないよう捨てる
let isDiscardingPendingInputs = false;
chrome.runtime.onMessage.addListener(message => {
	if (message?.type !== 'backup-restored') return;
	isDiscardingPendingInputs = true;
	location.reload();
});

export const loadFromStorage = (key, callback) => {
	chrome.storage.local.get(key, items => {
		callback(items[key]);
	});
};
/**
 * items を書き込んでから removeKeys を消す
 * @param {Object<string, any>} items
 * @param {string[]=} removeKeys
 * @returns {Promise<void>} 失敗したときは通知してから reject する
 */
export const writeToStorage = (items, removeKeys = []) => {
	return chrome.storage.local.set(items)
		.then(() => removeKeys.length ? chrome.storage.local.remove(removeKeys) : undefined)
		.catch(error => {
			console.error('保存に失敗しました', Object.keys(items), removeKeys, error);
			alert(`保存に失敗しました。\n直前の変更はページを再読み込みすると失われます。\n\n${error?.message ?? error}`);
			throw error;
		});
};
export const saveToStorage = (key, value) => {
	writeToStorage({[key]: value}).catch(() => {});
};

/**
 * unlimitedStorage のため上限 (QUOTA_BYTES) は適用されない
 * @returns {Promise<{
 *	bytesInUse: number;
 * }>}
 */
export const fetchUsage = () => {
	return chrome.storage.local.getBytesInUse().then(bytesInUse => ({bytesInUse}));
};

/**
 * @template T
 * @param {string} settingKey
 * @param {T} defaultValue
 * @returns {[
* 	T,
* 	function(T): void
* ]}
*/
export const useSetting = (settingKey, defaultValue) => {
	const storageKey = `setting.${settingKey}`;
	const [value, setValue] = useState(defaultValue);
	useEffect(() => {
		loadFromStorage(storageKey, savedValeu => {
			setValue(savedValeu ?? defaultValue);
		});
	}, [storageKey, defaultValue]);
	const update = useCallback(newValue => {
		saveToStorage(storageKey, newValue);
		setValue(newValue);
	}, [storageKey]);
	return [value, update];
};

/**
 * 保存する一覧。読み込み方と書き込み方は呼び出し側が決める
 * @template T
 * @param {function(function(T[]): void): void} load 読み込んだ一覧を渡す。変わったら読み込み直す
 * @param {function(T[]): void} write
 * @returns {{
 * 	allList: T[]
 * 	add: function(T): void
 * 	save: function(): void
 * 	saveList: function(function(T[]): T[]): void
 * 	remove: function(T): void
 * }}
 */
export const useList = (load, write) => {
	const [allList, setList] = useState(() => {
		// 変数に入れないと any ではなく never 型となってしまい、 setList 部分で型エラーとなる問題対策
		const empty = [];
		return empty;
	});
	// 入力欄 (LazyInput) は後から save するので、描画を待たずに最新の一覧を書き込めるよう持っておく
	// (setList の更新関数の中で書き込むと、描画していない更新があるときは次の描画まで書き込みが遅れ、閉じたときに失われる)
	const latestListRef = useRef(allList);
	const update = useCallback(list => {
		latestListRef.current = list;
		setList(list);
	}, []);
	useEffect(() => {
		load(update);
	}, [load, update]);
	/** 最新の一覧から作った新しい一覧に置き換えて保存する */
	const saveList = useCallback(change => {
		const newList = change(latestListRef.current);
		write(newList);
		update(newList);
	}, [write, update]);
	const add = useCallback(value => {
		saveList(list => [...list, value]);
	}, [saveList]);
	const save = useCallback(() => {
		// 記録は書き換えられる (mutable) ため、作り直して描画し直す
		saveList(list => [...list]);
	}, [saveList]);
	const remove = useCallback(value => {
		saveList(list => list.filter(v => v !== value));
	}, [saveList]);
	return {
		allList,
		add,
		save,
		saveList,
		remove,
	};
};

/**
 * 1つのキーに保存する一覧
 * @template T
 * @param {string} storageKey
 * @param {Object} options
 * @param {function(any): T=} options.transform
 * @param {Object[]=} options.defaultValue
 * @returns {ReturnType<typeof useList<T>>}
 */
export const useStorageList = (storageKey, {
	transform,
	defaultValue,
} = {}) => {
	const load = useCallback(setList => {
		loadFromStorage(storageKey, list => {
			setList((list ?? defaultValue ?? []).map(transform ?? (v => v)));
		});
	}, [storageKey, defaultValue, transform]);
	const write = useCallback(list => saveToStorage(storageKey, list), [storageKey]);
	return useList(load, write);
};

/**
 * 記録の一覧。保存は開始月ごとのキーに分け、変わった月だけ書き込む
 * @returns {ReturnType<typeof useList<TimeRecord>>}
 */
export const useRecordList = () => {
	/**
	 * 月ごとのキーに前回保存した JSON（保存のたびに作り直す）
	 * 読み込むまでは null（storage の内容が分からないうちに書き込むと、その月の他の記録を消してしまう）
	 * @type {React.MutableRefObject<Map<string, string> | null>}
	 */
	const savedJsonRef = useRef(null);
	const write = useCallback(list => {
		if (!savedJsonRef.current) return;
		const {items, removeKeys, savedJson} = planRecordSave(list, savedJsonRef.current);
		if (Object.keys(items).length === 0 && removeKeys.length === 0) return;
		savedJsonRef.current = savedJson;
		writeToStorage(items, removeKeys).catch(() => {
			// 次の保存でやり直すよう、書き込めなかった月とキーを保存されていないとみなす（後の保存が先に終わっていても、その分は消さない）
			markUnsaved(savedJsonRef.current, {items, removeKeys});
		});
	}, []);
	const load = useCallback(setList => {
		chrome.storage.local.get(null, items => {
			const {records, savedJson} = loadRecords(items, TimeRecord.load);
			savedJsonRef.current = savedJson;
			setList(records);
			// 以前の形式 (1つのキーに全件) なら、月ごとのキーに移す（移すものがなければ何も書き込まない）
			write(records);
		});
	}, [write]);
	return useList(load, write);
};

/** 入力が止まってから反映するまでの時間 */
const inputCommitDelayMs = 1000;

/**
 * 文字入力のたびに全件を保存・再描画しないよう、入力中の文字はこの入力欄の中だけで持つ input
 * onCommit は入力が止まったとき・入力欄から離れたとき・ページが隠れたとき (閉じるときも先に hidden になる) に呼ぶ
 * @param {{
 * 	value: string | undefined;
 * 	onCommit: function(string): void;
 * 	inputRef?: any; // TODO: type定義
 * } & Object<string, any>} param0 そのほかは input にそのまま渡す
 */
export const LazyInput = ({
	value,
	onCommit,
	inputRef,
	...props
}) => {
	const [text, setText] = useState(value ?? '');
	// 反映した値や、ほかから変わった値を表示する
	useEffect(() => setText(value ?? ''), [value]);
	const handlers = useMemo(() => {
		// 反映先は入力したときの onCommit にする (待っているあいだに表示する記録が替わっても、元の記録に反映する)
		const writer = createDebouncedWriter(pending => {
			if (!isDiscardingPendingInputs) pending.onCommit(pending.text);
		}, inputCommitDelayMs);
		const onVisibilityChange = () => {
			if (document.visibilityState === 'hidden') writer.flush();
		};
		return {
			writeSoon: writer.writeSoon,
			// 入力途中の文字を持つのはフォーカス中の入力欄だけなので、そのあいだだけ見張る
			onFocus: () => document.addEventListener('visibilitychange', onVisibilityChange),
			onBlur: () => {
				document.removeEventListener('visibilitychange', onVisibilityChange);
				writer.flush();
			},
		};
	}, []);
	useEffect(() => handlers.onBlur, [handlers]);
	return createElement('input', {
		...props,
		ref: inputRef,
		value: text,
		onChange: e => {
			setText(e.target.value);
			handlers.writeSoon({text: e.target.value, onCommit});
		},
		onFocus: handlers.onFocus,
		onBlur: handlers.onBlur,
	});
};

/**
 * 選択肢をフォーカスされたときに初めて作る select
 * フォーカスが外れたら選択肢を戻す（選択肢が増えて広がった幅を、同じ行のほかの表示がずれたままにならないよう戻す）
 * ToDo の全行に置いても、選択肢の DOM を作らないので軽い。それまでは選んでいる値の選択肢だけを作る
 * @param {{
 * 	value: string;
 * 	options: {value: string, label: string}[];
 * } & Object<string, any>} param0 そのほかは select にそのまま渡す（onFocus・onMouseDown・onBlur はこの部品が使うので渡せない）
 */
const LazySelect = ({
	value,
	options,
	...props
}) => {
	const [isReady, setReady] = useState(false);
	const ready = () => setReady(true);
	return createElement('select', {
		...props,
		value,
		// クリックでも開く前にフォーカスされるが、念のため押したときにも作る
		onFocus: ready,
		onMouseDown: ready,
		onBlur: () => setReady(false),
	}, (isReady ? options : options.filter(option => option.value === value)).map(option => createElement('option', {
		key: option.value,
		value: option.value,
	}, option.label)));
};

const titleSize = 40;

/**
 *
 * @param {Object} param0
 * @param {{name: string}[]} param0.types
 * @param {TimeRecord} param0.record
 * @param {function(): void} param0.save
 * @param {function(TimeRecord): void=} param0.editTime
 * @param {function(TimeRecord): void=} param0.finishAndAddRecord
 * @param {boolean=} param0.isEditable
 * @param {boolean=} param0.hideDate
 * @param {any=} param0.titleRef // TODO: type定義
 * @param {any=} param0.revision MemoRecordView で描画し直すかの判定にだけ使う
 * @returns
 */
export const RecordView = ({
	types,
	record,
	save,
	editTime,
	finishAndAddRecord,
	isEditable = true, // FIXME: 名前の適切化
	hideDate = false,
	titleRef,
}) => {
	// TODO: 縦位置を揃えたい
	return createElement(
		React.Fragment,
		{},
		`${Formats[hideDate ? 'localeTimeString' : 'localeDateTimeString'](record.start)}～${record.end ? Formats.localeTimeString(record.end) : ''}`,
		`(${Formats.seconds(record.workTimeSeconds)})`,
		editTime && createElement(
			'button',
			{
				onClick: () => {
					editTime(record);
				},
			},
			'時刻編集',
		),
		createElement(
			'select',
			{
				value: record.type,
				onChange: e => {
					// FIXME: mutableをやめる
					record.setType(e.target.value);
					save();
				},
			},
			typesToNamesWithCurrent(types, record.type).map((type, i) => {
				return createElement('option', {
					key: i,
					value: type,
				}, type);
			}),
		),
		createElement(
			LazyInput,
			{
				inputRef: titleRef,
				value: record.title || '',
				placeholder: 'タイトル',
				size: titleSize,
				onCommit: title => {
					// FIXME: mutableをやめる
					record.setTitle(title);
					save();
				},
			},
		),
		createElement(
			LazyInput,
			{
				value: record.memo || '',
				placeholder: 'メモ',
				onCommit: memo => {
					// FIXME: mutableをやめる
					record.setMemo(memo);
					save();
				},
			},
		),
		isEditable && (
			record.end ? createElement(
				'button',
				{
					onClick: () => {
						finishAndAddRecord?.(record);
					},
				},
				'再開',
			) : createElement(
				'button',
				{
					onClick: () => {
						// FIXME: mutableをやめる
						record.finish();
						save();
					},
				},
				'終了',
			)
		),
	);
};

/**
 * 集計結果の詳細のように多くの記録を並べるときの RecordView。計測中の時間を表示し直す毎秒の再描画で、終了した記録を描画し直さない
 * 記録は書き換えられる (mutable) ため record が同じでも中身が変わっていることがある。そのため保存のたびに作り直される一覧を revision に渡し、それも比べる
 * 計測中の記録は経過時間が変わるため、いつも描画し直す
 */
export const MemoRecordView = memo(RecordView, (prev, next) => {
	const keys = Object.keys(next);
	return !!next.record.end && keys.length === Object.keys(prev).length && keys.every(key => prev[key] === next[key]);
});

/**
 * 記録の開始・終了時刻を編集する
 * 前後の記録と重ならず、開始日の中 (0:00～24:00) に収まる範囲に制限する
 * @param {{
 * 	record: TimeRecord;
 * 	prev?: TimeRecord;
 * 	next?: TimeRecord;
 * 	save: function(): void;
 * 	remove: function(TimeRecord): void;
 * }} param0
 */
export const EditTimeForm = ({
	record,
	prev,
	next,
	save,
	remove,
}) => {
	const initialStart = Formats.ISODateTimeString(record.start);
	const initialEnd = record.end ? Formats.ISODateTimeString(record.end) : '';
	const [start, setStart] = useState(initialStart);
	const [end, setEnd] = useState(initialEnd);
	const min = Formats.ISODateTimeString(Math.max(prev?.end ?? prev?.start ?? 0, startOfDate(new Date(record.start)).getTime()));
	const maxMs = Math.min(next?.start ?? Date.now(), record.endOfStartDate);
	const max = Formats.ISODateTimeString(maxMs);
	// 開始が 24:00 だと翌日の記録扱いになるため、開始は 1 秒手前までにする
	const startMax = Formats.ISODateTimeString(Math.min(maxMs, record.endOfStartDate - 1000));
	// 計測中に戻せるのは今日の最後の記録だけ (前日以前は 24:00 で自動終了されるため)
	const canResume = !next && record.isDateOf(startOfDate());
	// 削除した時間帯を、同じ日の前後の記録で埋めることもできる
	const removeOptions = [
		{value: 'remove', label: '削除', message: 'この記録を削除しますか？'},
		prev?.endOfStartDate === record.endOfStartDate && {
			value: 'remove-extend-prev',
			label: '削除して前の記録を延ばす',
			message: 'この記録を削除し、前の記録の終了をこの記録の終了まで延ばしますか？',
			// 消す記録が計測中なら、前の記録が計測中になる
			beforeRemove: () => prev.setTime(prev.start, record.end),
		},
		next?.endOfStartDate === record.endOfStartDate && {
			value: 'remove-extend-next',
			label: '削除して次の記録を早める',
			message: 'この記録を削除し、次の記録の開始をこの記録の開始まで早めますか？',
			beforeRemove: () => next.setTime(record.start, next.end),
		},
	].filter(option => !!option);
	return createElement(
		'form',
		{
			method: 'dialog',
			// 入力値のチェック (前後の記録と重ならない・終了は開始以降) は input の min/max/required で行う
			onSubmit: e => {
				const submitter = /** @type {HTMLButtonElement | null} */ (/** @type {SubmitEvent} */ (e.nativeEvent).submitter);
				const removeOption = removeOptions.find(option => option.value === submitter?.value);
				if (removeOption) {
					// 前後の記録を先に書き換えてから消すと、保存が1回で済む
					// FIXME: mutableをやめる
					removeOption.beforeRemove?.();
					remove(record);
					return;
				}
				// datetime-local の値はタイムゾーンなしのため、ローカル時刻として解釈される
				// 秒未満を落とさないよう、変更していない値は元のまま使う
				const startMs = start === initialStart ? record.start : new Date(start).getTime();
				const endMs = end === initialEnd ? record.end : end ? new Date(end).getTime() : undefined;
				// FIXME: mutableをやめる
				record.setTime(startMs, endMs);
				save();
			},
		},
		createElement('h3', {}, record.title ? `${record.type}(${record.title})` : record.type),
		createElement(
			'label',
			{},
			'開始: ',
			createElement('input', {
				type: 'datetime-local',
				step: 1,
				required: true,
				value: start,
				min,
				max: startMax,
				onChange: e => setStart(e.target.value),
			}),
		),
		createElement('br'),
		createElement(
			'label',
			{},
			'終了: ',
			createElement('input', {
				type: 'datetime-local',
				step: 1,
				required: !canResume,
				value: end,
				min: start,
				max,
				onChange: e => setEnd(e.target.value),
			}),
			canResume && '(空欄にすると計測中に戻る)',
		),
		createElement('button', {}, '確定'),
		createElement('br'),
		removeOptions.map(({value, label, message}) => createElement('button', {
			key: value,
			value,
			// 入力途中の時刻が不正でも削除できるよう、入力値のチェックをしない
			formNoValidate: true,
			onClick: e => {
				if (!window.confirm(message)) e.preventDefault();
			},
		}, label)),
	);
};

/**
 * url をすでに開いているタブがあれば、そのタブとウィンドウを前面に出す。なければ新しいタブで開く
 * （background.js の open_or_focus と同じような動き。こちらは任意の URL なので、match pattern の tabs.query({url}) ではなく完全一致で探す）
 * タブの URL と完全一致で比べるので、url は正規化しておく（a 要素の href など）
 * @param {string} url
 */
const focusOrOpenTab = async url => {
	// tab.url を読むには "tabs" 権限が要る
	const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
	if (tab) {
		try {
			await chrome.tabs.update(tab.id, {active: true});
			// ここまで成功したら新しいタブは開かない。ウィンドウを前面に出せなくても、切り替えは済んでいる
			chrome.windows.update(tab.windowId, {focused: true}).catch(console.warn);
			return;
		} catch (e) {
			// 探した後にタブが閉じられた、タブのドラッグ中で切り替えられない、など。クリックしても何も起きないことがないよう、新しいタブで開く
			console.warn(e);
		}
	}
	window.open(url, '_blank', 'noopener');
};

/**
 * メモの URL のリンクのクリック。開いているタブがあれば切り替える
 * @param {React.MouseEvent<HTMLAnchorElement>} e
 */
const onMemoLinkClick = e => {
	// Ctrl・Shift などを押しながらのクリックは、ブラウザーの動き（新しいタブ・ウィンドウで開く）のままにする
	if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
	e.preventDefault();
	// href 属性ではなく、正規化された URL (例: ホスト名が小文字、末尾の / あり) を渡す
	focusOrOpenTab(e.currentTarget.href);
};

/**
 * 開いているタブの URL と、各ウィンドウで表示中（アクティブ）のタブの URL の一覧。
 * タブが開く・閉じる・切り替わる・URL が変わるたびに取り直し、使っている部品に知らせる（useSyncExternalStore 用）
 * どの部品も使わないページでは何もしないよう、最初に使われたときに取得とイベントの登録をする
 */
const openTabUrls = (() => {
	/** @type {Set<string | undefined>} */
	let urls = new Set();
	/** @type {Set<string | undefined>} */
	let activeUrls = new Set();
	/** @type {Set<function(): void>} */
	const listeners = new Set();
	let started = false;
	let querying = false;
	let changedWhileQuerying = false;
	/** getSnapshot で返す一覧。中身が変わったときだけ差し替え、読む部品（App 全体）を無駄に描き直さない */
	let snapshot = urls;
	// ウィンドウを閉じたときなど、イベントが続けて来ても取得は 1 つずつにする（古い結果で上書きしないように）
	const refresh = async () => {
		if (querying) {
			changedWhileQuerying = true;
			return;
		}
		querying = true;
		try {
			do {
				changedWhileQuerying = false;
				const tabs = await chrome.tabs.query({});
				urls = new Set(tabs.map(tab => tab.url));
				activeUrls = new Set(tabs.filter(tab => tab.active).map(tab => tab.url));
			} while (changedWhileQuerying);
		} catch (e) {
			// 途中で失敗しても、それまでに取れた一覧は表示に使う
			console.warn(e);
		} finally {
			// 取得に失敗しても、次のイベントで取り直せるようにする
			querying = false;
		}
		if (urls.size !== snapshot.size || [...urls].some(url => !snapshot.has(url))) snapshot = urls;
		listeners.forEach(listener => listener());
	};
	const start = () => {
		started = true;
		[chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onReplaced, chrome.tabs.onActivated].forEach(event => event.addListener(refresh));
		chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
			if (changeInfo.url !== undefined) refresh();
		});
		refresh();
	};
	return {
		/** 一覧が変わったときだけ別のオブジェクトになる（useSyncExternalStore の getSnapshot 用） */
		getSnapshot: () => snapshot,
		/** @param {function(): void} listener */
		subscribe: listener => {
			if (!started) start();
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		/** @param {string} url */
		has: url => urls.has(url),
		/** @param {string} url */
		isActive: url => activeUrls.has(url),
	};
})();

/**
 * メモが URL だけか（URL ならリンクにする）
 * @param {string | undefined} memo
 */
const isUrlMemo = memo => !!memo?.match(/^http[^ ]+$/);

/**
 * タブの URL と比べられるように正規化する（a 要素の href と同じ形）。URL として読めなければそのまま
 * @param {string} url
 */
const normalizeUrl = url => {
	try {
		return new URL(url).href;
	} catch {
		return url;
	}
};

/**
 * メモの URL のリンク。その URL のタブが開いていれば印を付ける。どれかのウィンドウで表示中のタブなら、行ごと目立たせる印にする
 * @param {{
 * 	url: string;
 * 	text: string;
 * }} param0
 */
const MemoLink = ({url, text}) => {
	const href = normalizeUrl(url);
	const tabState = useSyncExternalStore(openTabUrls.subscribe, () => openTabUrls.isActive(href) ? 'active' : openTabUrls.has(href) ? 'open' : undefined);
	return createElement(
		React.Fragment,
		{},
		createElement('a', {
			href,
			target: '_blank',
			onClick: onMemoLinkClick,
		}, text),
		tabState === 'active' ? createElement('span', {
			className: 'open-tab active-tab',
			title: 'この URL のタブを表示中です（リンクのクリックで切り替えます）',
		}, '表示中') : tabState === 'open' && createElement('span', {
			className: 'open-tab',
			title: 'この URL のタブが開いています（リンクのクリックで切り替えます）',
		}, 'タブあり'),
	);
};

const groupNothingName = '(グループなし)';
/** 期限がこれより近い ToDo を「期限が近い」とする */
const closeToDeadlineMs = 3 * 24 * 60 * 60 * 1000;

/**
 * @param {{
 * 	todo: Todo;
 * 	isTodoEditMode: boolean;
 * 	usingTodoGroup: boolean;
 * 	usingTodoDeadline: boolean;
 * 	usingTodoEstimation: boolean;
 * 	todos: Todo[],
 * 	todoGroups: string[],
 * 	saveTodo: function(): void
 * 	finishAndAddRecord: function(TimeRecord | Todo): void
 * 	types: {name: string}[];
 * 	todoWorkTimeTatal: number;
 * 	isDuplicate: boolean;
 * 	showSubtotal: function(): void;
 * 	onGroupChanged?: function(Todo, string | undefined): void; // グループを変えたあとに、変える前のグループを渡して呼ぶ
 * }} param0
 * @returns
 */
export const TodoRow = ({
	todo,
	isTodoEditMode,
	usingTodoGroup,
	usingTodoDeadline,
	usingTodoEstimation,
	todos,
	todoGroups,
	saveTodo,
	finishAndAddRecord,
	types,
	todoWorkTimeTatal,
	isDuplicate,
	showSubtotal,
	onGroupChanged,
}) => {
	const hasUrlMemo = isUrlMemo(todo.memo);
	const i = todos.indexOf(todo);
	return createElement(
		React.Fragment,
		{},
		isTodoEditMode && createElement(
			'button',
			{
				onClick: () => {
					const desc = todo.title || todo.memo || '-';
					const message = `「${todo.type}(${desc})」を削除しますか？`;
					if (window.confirm(message)) {
						// FIXME: mutableをやめる
						// todos.toSpliced が使える
						todos.splice(i, 1);
						saveTodo();
					}
				},
			},
			'削除',
		),
		// グループは表示モードでも変えられる（メモの URL をリンクのまま使えるように）
		usingTodoGroup && createElement(
			LazySelect,
			{
				value: todoGroups.includes(todo.group ?? '') ? todo.group : '',
				options: [...todoGroups, ''].map(todoGroup => ({value: todoGroup, label: todoGroup || groupNothingName})),
				style: {
					userSelect: 'none', // TODO listをコピーしやすくするため
				},
				onChange: e => {
					const prevGroup = todo.group;
					// FIXME: mutableをやめる
					todo.group = e.target.value || undefined;
					saveTodo();
					onGroupChanged?.(todo, prevGroup);
				},
			},
		),
		createElement(
			'button',
			{
				onClick: () => {
					finishAndAddRecord(todo);
				},
				style: {
					userSelect: 'none', // TODO listをコピーしやすくするため
				},
			},
			'開始',
		),
		usingTodoDeadline && (isTodoEditMode ? createElement(
			'input',
			{
				type: 'date',
				title: '期限',
				defaultValue: todo.deadline && Formats.ISODateString(new Date(todo.deadline)),
				className: todo.deadline && 'has-deadline',
				onChange: e => {
					if (e.target.validity.badInput) return;
					// TODO: 全localeで日付保存が問題ないか確認
					todo.deadline = e.target.value ? startOfDate(new Date(e.target.valueAsNumber)).getTime() : undefined;
					saveTodo();
				},
			},
		) : todo.deadline && createElement('span', {
			className: todo.deadline < Date.now() ? 'expired-deadline' : todo.deadline < (Date.now() + closeToDeadlineMs) ? 'close-to-deadline' : null,
		}, `(-${Formats.localeDeadlineDateString(todo.deadline)})`)),
		' [',
		createElement('span', {
			title: 'クリックで日別内訳を表示',
			style: {
				cursor: 'pointer',
			},
			onClick: showSubtotal,
		}, Formats.seconds(todoWorkTimeTatal)),
		usingTodoEstimation && createElement(React.Fragment, {},
			' / ',
			isTodoEditMode && createElement(LazyInput, {
				type: 'text',
				value: todo.estimation,
				placeholder: '見積もり',
				size: 4,
				onCommit: value => {
					// FIXME: mutableをやめる
					const num = Number(value);
					todo.estimation = Number.isNaN(num) || num < 0 ? undefined : value;
					saveTodo();
				},
			}),
			isTodoEditMode && '時間',
			!isTodoEditMode && Formats.seconds(todo.estimation ? Number(todo.estimation) * 60 * 60 : 0),
			todo.estimation && ` (${Formats.percent(todoWorkTimeTatal / (Number(todo.estimation) * 60 * 60))})`,
		),
		'] ',
		isTodoEditMode ? createElement(
			'select',
			{
				value: todo.type,
				onChange: e => {
					// FIXME: mutableをやめる
					todo.type = e.target.value;
					saveTodo();
				},
			},
			typesToNamesWithCurrent(types, todo.type).map((type, i) => {
				return createElement('option', {
					key: i,
					value: type,
				}, type);
			}),
		) : todo.type,
		isTodoEditMode ? createElement(
			LazyInput,
			{
				value: todo.title,
				placeholder: 'タイトル',
				size: titleSize,
				onCommit: title => {
					// FIXME: mutableをやめる
					todo.title = title;
					saveTodo();
				},
			},
		) : (
			hasUrlMemo ? createElement(MemoLink, {
				url: todo.memo,
				text: `(${todo.title || todo.memo})`, // TODO: 区切り()がリンクになって統一感がない問題に対応≒区切りを()から変更
			}) : `(${todo.title || '-'})`
		),
		isTodoEditMode ? createElement(
			LazyInput,
			{
				value: todo.memo,
				placeholder: 'メモ / URL',
				onCommit: memo => {
					// FIXME: mutableをやめる
					todo.memo = memo;
					saveTodo();
				},
			},
		) : hasUrlMemo ? '' : todo.memo,
		isDuplicate && createElement('span', {
			className: 'duplicate-todo',
		}, '※分類・タイトルが重複（時間は先に登録したToDoに計上）'),
	);
};

/**
 *
 * @param {import("react").PropsWithChildren<{
 * 	checked: boolean,
 * 	onChange: function(boolean): void,
 * 	disabled?: boolean
 * }>} param0
 * @returns
 */
export const Checkbox = ({
	children,
	checked,
	onChange,
	disabled = false,
}) => {
	return createElement(
		'label',
		{
			style: {
				userSelect: 'none',
				cursor: 'pointer',
			},
		},
		createElement(
			'input',
			{
				type: 'checkbox',
				checked,
				onChange: e => {
					onChange(e.target.checked);
				},
				disabled,
				style: {
					verticalAlign: 'middle',
					cursor: 'pointer',
				},
			},
		),
		createElement(
			'span',
			{
				style: {
					verticalAlign: 'middle',
				},
			},
			children,
		),
	);
};

// forwardRefの型指定が難しいためhookにした
export const useDialog = () => {
	/** @type {React.MutableRefObject<HTMLDialogElement | null>} */
	const dialogRef = useRef(null);
	const showModalDialog = useCallback(() => dialogRef.current?.showModal(), []);

	/**
	 * @param {import("react").PropsWithChildren<{}>} param0
	 */
	const Dialog = ({
		children,
	}) => createElement(
		'dialog', {
			ref: dialogRef,
			onClick: e => {
				if (e.target === dialogRef.current) {
					// backdrop クリック時は閉じる
					dialogRef.current.close();
				}
			},
		},
		createElement(
			'div',
			{
				style: {
					minWidth: 500,
					minHeight: 500,
				},
			},
			createElement(
				'div',
				{
					style: {
						display: 'flex',
						justifyContent: 'flex-end',
					},
				},
				createElement('button', {
						onClick: e => {
							e.preventDefault();
							dialogRef.current?.close();
						},
					}, '閉じる'),
				),
			children,
		),
	);
	return {
		Dialog: useCallback(Dialog, []),
		showModalDialog,
	};
};

/**
 * アクセスキーの入力欄。他で使っているキーは入力できない
 * @param {Object} param0
 * @param {string=} param0.value
 * @param {string[]} param0.usedAccessKeys
 * @param {function(string): void} param0.onChange 未入力なら ''
 */
const AccessKeyInput = ({value, usedAccessKeys, onChange}) => {
	return createElement(
		'input',
		{
			title: 'アクセスキー: ' + (value || 'なし'),
			placeholder: 'アクセスキーなし',
			// 自分のキーは入力し直せるよう除く (大文字小文字は区別しない)
			pattern: `[^${usedAccessKeys.filter(c => c.toLowerCase() !== value?.toLowerCase()).map(escapeCharacterClassMetaChar).join('')}]`,
			defaultValue: value,
			maxLength: 1,
			size: 2,
			onBlur: e => {
				if (e.target.validity.patternMismatch) {
					// 別の入力欄を編集して不正じゃなくなった場合に`:invalid`ではなくなり正常に登録されたと誤解するため、保存されている値に戻す
					e.target.value = value ?? '';
				}
			},
			onChange: e => {
				if (e.target.validity.patternMismatch) return;
				onChange(e.target.value);
			},
		},
	);
};

/** ボタンの表示名。アクセスキーがあれば付ける */
const withAccessKey = (label, accessKey) => label + (accessKey ? ` (${accessKey})` : '');

/**
 * ※ setTodoEditMode を外でも使用しているため、 state をこのコンポーネント内に閉じ込めるのは断念
 * @param {import("react").PropsWithChildren<{
* 	checked: boolean,
* 	onChange: function(boolean): void,
* }>} param0
* @returns
*/
export const EditModeTab = ({
	children,
	checked,
	onChange,
}) => {
	const contentsBorderRadius = '0.5em';
	return createElement(
		React.Fragment,
		{},
		createElement(
			'div', {
				className: 'sticky',
				style: {
					paddingLeft: contentsBorderRadius, // 角の丸みの上にタブが乗らないようにずらす
				},
			},
			createElement('button', {
				onClick: () => onChange(false),
				className: ['tab', !checked && 'selected'].filter(Boolean).join(' '),
			}, '表示モード'),
			createElement('button', {
				onClick: () => onChange(true),
				className: ['tab', checked && 'selected'].filter(Boolean).join(' '),
			}, '編集モード'),
		),
		createElement(
			'div', {
				style: {
					border: 'solid 1px grey',
					borderRadius: contentsBorderRadius,
					padding: '5px',
				},
			},
			children,
		),
	);
};

/** 古い ToDo を畳むとき、一覧ごとに表示する件数 */
const recentTodoCount = 5;

const defaultTodoGroups = [
	'対応待ち',
	'template',
];

const defaultTypes = [{
	name: 'メールチェック',
}, {
	name: 'ミーティング',
}, {
	name: 'レビュー',
}, {
	name: '中断',
}];

/**
 * @param {{tree: WorkTimeTree[], ordered?: boolean}} param0
 */
const WorkTimeTreeList = ({tree, ordered}) => createElement(ordered ? 'ol' : 'ul', {}, tree.map(({key, seconds, children}) => {
	return createElement(
		'li',
		{key},
		// 名前の長さで時間の位置がずれないよう、集計結果と同じく時間を先に出す
		// キーが空になるのはタイトルだけ
		`[${Formats.seconds(seconds)}] ${key || '(タイトルなし)'}`,
		children && createElement(WorkTimeTreeList, {tree: children}),
	);
}));
// 閉じたダイアログの中身も毎秒の再描画で作り直さないよう、tree が変わったときだけ描画する
const MemoWorkTimeTreeList = memo(WorkTimeTreeList);

const App = () => {
	const {
		allList: todos,
		add: addTodo,
		save: saveTodo,
	} = useStorageList('todo');
	const [newTodoType, setNewTodoType] = useState('');
	/** @type{ReturnType<typeof useRef<HTMLInputElement>>} */
	const currentTitleRef = useRef();
	/** @type{ReturnType<typeof useRef<HTMLInputElement>>} */
	const newTodoTitleRef = useRef();
	const [newTodoTitle, setNewTodoTitle] = useState('');
	const [newTodoMemo, setNewTodoMemo] = useState('');
	const [newTodoGroup, setNewTodoGroup] = useState('');
	// 古い ToDo を表示しているグループ（グループなしは undefined）。開き直すと畳んだ状態に戻る
	const [expandedTodoLists, setExpandedTodoLists] = useState(() => new Set());
	// メモの URL のタブが開いている ToDo は畳まない。タブが開く・閉じるたびに描き直す
	const openUrls = useSyncExternalStore(openTabUrls.subscribe, openTabUrls.getSnapshot);
	/**
	 * 直前の変更を元に戻すための表示。間違えて変えたときに、何をどう変えたかを見せて戻せるようにする
	 * isValid が false の間（対象の ToDo を消した・その後に変えたなど）は、戻すと別の状態を壊すので出さない
	 * @type {[{message: string, undo: function(): void, isValid: function({todos: Todo[], todoGroups: string[]}): boolean} | undefined, function(any): void]}
	 */
	const [undoable, setUndoable] = useState();

	const {
		allList: types,
		add: addType,
		save: saveType,
		saveList: saveTypeList,
		remove: removeType,
	} = useStorageList('type', {
		defaultValue: defaultTypes,
	});
	const {
		allList: todoGroups,
		add: addTodoGroup,
		saveList: saveTodoGroupList,
		remove: removeTodoGroup,
	} = useStorageList('todo-group', {
		defaultValue: defaultTodoGroups,
	});
	/**
	 * ToDo のグループを変えたら、移動先と元に戻すボタンを出す（移動先で古い ToDo として畳まれても一覧は開かない）
	 * @param {Todo} todo
	 * @param {string} [prevGroup]
	 */
	const onTodoGroupChanged = (todo, prevGroup) => {
		// 一覧と同じく、グループ一覧にない名前は「(グループなし)」として扱う（グループなしは undefined）
		const listKeyOf = group => todoGroups.includes(group) ? group : undefined;
		const nameOf = group => group ?? groupNothingName;
		const [from, to] = [listKeyOf(prevGroup), todo.group];
		setUndoable({
			message: `「${todo.type}(${todo.title || todo.memo || '-'})」を「${nameOf(from)}」から「${nameOf(to)}」へ移動しました`,
			undo: () => {
				// グループ一覧にない名前も、あとでそのグループを作り直したときに戻れるよう、そのまま戻す
				// FIXME: mutableをやめる
				todo.group = prevGroup;
				saveTodo();
			},
			// 移動元のグループの削除・名前変更や、ToDo の削除・移動のし直しのあとは戻さない
			isValid: ({todos, todoGroups}) => todos.includes(todo) && todo.group === to && (from === undefined || todoGroups.includes(from)),
		});
	};
	const [newType, setNewType] = useState('');

	const {
		allList,
		add,
		save,
		remove,
	} = useRecordList();

	const [isTypeEditMode, setTypeEditMode] = useState(false);
	const [isTodoEditMode, setTodoEditMode] = useState(false);
	const [isInputToDoFromClipboardEnabled, setInputToDoFromClipboardEnabled] = useSetting('clipboard-to-todo', false);
	const [usingTodoGroup, setTodoGroup] = useSetting('use-todo-group', false);
	const [usingTodoDeadline, setTodoDeadline] = useSetting('use-todo-deadline', false);
	const [usingTodoEstimation, setTodoEstimation] = useSetting('use-todo-estimation', false);
	const [isDetailVisible, setDetailVisible] = useSetting('detail-visible', false);
	const [hideNoTitleOrMemo, setHideNoTitleOrMemo] = useSetting('no-title_or_memo', true);
	const [isAggregationVisible, setAggregationVisible] = useSetting('aggregation-visible', false);
	// 「現在」の終了・一つ前を再開ボタンのアクセスキー。未設定 (undefined) なら既定のキー、なしにしたときは '' を保存する
	const [savedStopAccessKey, setStopAccessKey] = useSetting('stop-access-key', undefined);
	const [savedResumeAccessKey, setResumeAccessKey] = useSetting('resume-access-key', undefined);
	/** 既定のキーが分類で使われていれば、ぶつからないようキーなしにする */
	const defaultAccessKey = key => types.some(type => type.accessKey?.toLowerCase() === key.toLowerCase()) ? '' : key;
	const stopAccessKey = savedStopAccessKey ?? defaultAccessKey('Q');
	const resumeAccessKey = savedResumeAccessKey ?? defaultAccessKey('R');

	useEffect(() => {
		if (!isInputToDoFromClipboardEnabled) return;
		// クリップボードの中身をToDo登録
		const listener = event => {
			// 入力欄にフォーカスがあり貼り付けた場合は対象外とする
			// ※ 個別の入力欄に貼り付けた際の入力は直感的な動作にできないため妥協
			if (event.target?.['tagName'] === 'INPUT') return; // TODO: 入力欄判定の改善
			if (!event.clipboardData) return;
			readClipboardData(event.clipboardData)?.then(({text, url}) => {
				setTodoEditMode(true);
				if (url) {
					setNewTodoTitle(text);
					setNewTodoMemo(url);
				} else {
					setNewTodoTitle(text);
				}
				// input要素が描画されてからじゃないとrefに値(要素)が存在しないため、少し待つ
				setTimeout(() => {
					newTodoTitleRef.current?.focus();
				}, 100);
			});
		};
		window.addEventListener('paste', listener);
		return () => window.removeEventListener('paste', listener);
	}, [isInputToDoFromClipboardEnabled]);

	/** @type{ReturnType<
	 *  typeof useState<
	 *   Awaited<
	 *    ReturnType<
	 *     typeof fetchUsage
	 *    >
	 *   >
	 *  >
	 * >} */
	const [usage, setUsage] = useState();
	useEffect(() => {
		fetchUsage().then(setUsage);
	}, []);

	const usedAccessKeys = useMemo(() => {
		return [stopAccessKey, resumeAccessKey, ...types.map(type => type.accessKey)].filter(Boolean).flatMap(c => {
			// アクセスキーは大文字小文字を区別しない
			const L = c.toLowerCase();
			const U = c.toUpperCase();
			if (L === U) return [L];
			return [L, U];
		});
	}, [stopAccessKey, resumeAccessKey, types]);

	// 毎秒の再描画で全件を集計し直さないよう、終了済みの記録の集計はメモ化し、計測中の記録だけ毎回加算する
	// 記録を書き換えたときは save() / add() で allList を作り直すこと（作り直さないとメモ化した集計が古いままになる）
	const todoIndexByKey = useMemo(() => {
		/** @type{Map<string, number>} */
		const todoIndexByKey = new Map();
		todos.forEach((todo, i) => {
			const key = todoKeyOf(todo);
			if (!todoIndexByKey.has(key)) todoIndexByKey.set(key, i);
		});
		return todoIndexByKey;
	}, [todos]);
	// 作業時間が変わり続けるのは、今日開始した未終了の記録だけ（前日以前の未終了の記録はその日の終わりまでで固定）
	const today = startOfDate().getTime();
	const [finishedRecords, runningRecords] = useMemo(() => {
		/** @type{TimeRecord[]} */
		const finished = [];
		/** @type{TimeRecord[]} */
		const running = [];
		for (const record of allList) (!record.end && record.start >= today ? running : finished).push(record);
		return [finished, running];
	}, [allList, today]);
	const finishedTodoWorkTimes = useMemo(() => {
		const empty = todos.map(todo => ({todo, total: 0, subtotalByDate: new Map()}));
		return addRecordsToTodoWorkTimes(empty, todoIndexByKey, finishedRecords);
	}, [todos, todoIndexByKey, finishedRecords]);
	const todoWorkTimes = addRecordsToTodoWorkTimes(finishedTodoWorkTimes, todoIndexByKey, runningRecords);

	const recordedDayCount = useMemo(() => {
		return allList.map(record => Formats.localeDateString(record.start)).reduce((acc, date) => {
			return date === acc.date ? acc : {date, count: acc.count + 1};
		}, {date: 'null', count: 0}).count;
	}, [allList]);

	/** ToDo の時間・日ごとの合計ボタンで開く、日付別の小計 (開いた時点の値) */
	/** @type{ReturnType<typeof useState<{title: string, total: number, byDate: WorkTimeTree[]}>>} */
	const [subtotal, setSubtotal] = useState();
	const {
		Dialog: SubtotalDialog,
		showModalDialog: showSubtotalModalDialog,
	} = useDialog();

	/** @type{ReturnType<typeof useState<{record: TimeRecord, key: number}>>} */
	const [editTimeTarget, setEditTimeTarget] = useState();
	const {
		Dialog: EditTimeDialog,
		showModalDialog: showEditTimeModalDialog,
	} = useDialog();
	/**
	 * @param {TimeRecord} record
	 */
	const editTime = useCallback(record => {
		// 開くたびに key を変えて、前回キャンセルした入力内容を残さない
		setEditTimeTarget({record, key: Date.now()});
		showEditTimeModalDialog();
	}, [showEditTimeModalDialog]);
	const editTimeTargetIndex = editTimeTarget ? allList.indexOf(editTimeTarget.record) : -1;

	// TODO: 日付関連もう少し整理する
	const list = allList.filter(record => record.isDateOf(startOfDate()));

	const currentRecord = list[list.length - 1];
	const isRecording = Boolean(currentRecord && !currentRecord.end);
	// 計測中なら一つ前の記録、停止中なら最後の記録を再開する
	const resumeTarget = isRecording ? list.at(-2) : currentRecord;

	const [targetDate, setTargetDate] = useState(startOfDate());
	/** 集計する最終日 (この日を含む)。未指定なら上限なし */
	const [targetEndDate, setTargetEndDate] = useState(/** @type{Date=} */ (undefined));
	const targetEndMs = targetEndDate ? new Date(targetEndDate).setHours(24) : Infinity;
	// 日付の入力欄は入力途中の値を壊さないよう非制御のままにし、ボタンで期間を変えるときは key を変えて作り直す
	const [targetDateInputKey, renewTargetDateInputKey] = useReducer(count => count + 1, 0);
	/**
	 * @param {Date} start
	 * @param {Date} end この日を含む
	 */
	const setTargetRange = (start, end) => {
		setTargetDate(start);
		setTargetEndDate(end);
		renewTargetDateInputKey();
	};
	/**
	 * @param {number} monthOffset 0: 今月, -1: 先月
	 */
	const setTargetMonth = monthOffset => {
		const {start, end} = monthRangeOf(new Date(), monthOffset);
		setTargetRange(start, end);
	};
	/**
	 * base から dayOffset 日ずらした 1 日だけを集計する
	 * @param {Date} base
	 * @param {number} dayOffset 0: base の日, -1: 前日, 1: 翌日
	 */
	const setTargetDay = (base, dayOffset) => {
		const date = dayOf(base, dayOffset);
		setTargetRange(date, date);
	};
	const targetRecords = allList.filter(record => record.isDateOf(targetDate) && record.start < targetEndMs);
	const grouped = Map.groupBy(targetRecords, ({type}) => type);
	const targetWorkRecords = targetRecords.filter(record => !is勤務外(record.type));
	const totalWorkTimeSeconds = targetWorkRecords.reduce((acc, record) => acc + record.workTimeSeconds, 0);

	// 計測中の時間を表示し直すための再描画。allList は作り直さないので、allList に依存するメモ化は保たれる
	const [, rerender] = useReducer(count => count + 1, 0);
	useEffect(() => {
		const id = window.setInterval(() => {
			rerender();
		}, 1000);
		return () => window.clearInterval(id);
	}, []);

	useEffect(() => {
		// 終了し忘れたまま日付を跨いだ記録は、開始日の 24:00 で終了する
		// allList は毎秒作り直されないので、ページを開いたまま日付を跨いだときは today の変化で動かす
		const unfinished = allList.filter(record => !record.end && record.start < today);
		if (unfinished.length === 0) return;
		unfinished.forEach(record => {
			// FIXME: mutableをやめる
			record.end = record.endOfStartDate;
		});
		save();
	}, [allList, save, today]);

	const finishAndAddRecord = (args) => {
		// FIXME: mutableをやめる
		currentRecord?.finish();
		add(new TimeRecord(args));
	};

	return createElement(
		React.Fragment,
		{},
		createElement('h1', {}, 'Time Tracker'),
		createElement('button', {
			onClick: () => {
				chrome.tabs.getCurrent().then(tab => {
					if (tab === undefined) return;
					chrome.windows.getCurrent().then(({
						top, left, width, height,
					}) => {
						chrome.windows.create({
							top, left, width, height,
							tabId: tab.id,
							type: 'popup',
						});
					});
				});
			},
		}, 'Popupとして開く(URLクリック時に別ウィンドウで開くようになる)'),
		createElement('h2', {}, '分類'),
		createElement(
			EditModeTab, {
				checked: isTypeEditMode,
				onChange: setTypeEditMode,
			},
			createElement('ul', {}, types.map((type, i) => {
				return createElement(
					'li',
					{
						key: type.name,
						className: type.name === currentRecord?.type ? 'current' : undefined,
					},
					isTypeEditMode && createElement(
						'button',
						{
							onClick: () => {
								if (window.confirm(`「${type.name}」を削除しますか？`)) {
									removeType(type);
								}
							},
						},
						'削除',
					),
					isTypeEditMode && createElement('button', {
						disabled: i === 0,
						onClick: () => {
							saveTypeList(list => swapped(list, i, i - 1));
						},
					}, '上へ移動'),
					isTypeEditMode && createElement('button', {
						disabled: i === types.length - 1,
						onClick: () => {
							saveTypeList(list => swapped(list, i, i + 1));
						},
					}, '下へ移動'),
					createElement(
						'button',
						{
							accessKey: type.accessKey,
							onClick: () => {
								finishAndAddRecord({type: type.name});
								// 新しい記録の入力欄が描画されてからフォーカスする
								setTimeout(() => currentTitleRef.current?.focus());
							},
						},
						withAccessKey('開始', isTypeEditMode ? undefined : type.accessKey),
					),
					isTypeEditMode && createElement(AccessKeyInput, {
						value: type.accessKey,
						usedAccessKeys,
						onChange: accessKey => {
							// FIXME: mutableをやめる
							type.accessKey = accessKey || undefined;
							saveType();
						},
					}),
					type.name,
				);
			})),
			// 「現在」の終了・再開のアクセスキーも、分類のアクセスキーと重ならないようここで設定する
			isTypeEditMode && createElement(
				'div',
				{},
				'「現在」の終了: ',
				createElement(AccessKeyInput, {
					value: stopAccessKey,
					usedAccessKeys,
					onChange: setStopAccessKey,
				}),
				' 一つ前を再開: ',
				createElement(AccessKeyInput, {
					value: resumeAccessKey,
					usedAccessKeys,
					onChange: setResumeAccessKey,
				}),
			),
			isTypeEditMode && createElement(
				'form',
				{
					onSubmit: e => {
						e.preventDefault();
						if (types.some(({name}) => name === newType)) {
							alert(`分類「${newType}」は既に存在します`);
							return;
						}
						addType({
							name: newType,
						});
						setNewType('');
					},
				},
				createElement(
					'input',
					{
						required: true,
						value: newType,
						placeholder: '分類',
						onChange: e => {
							setNewType(e.target.value);
						},
					},
				),
				createElement('button', {}, '分類追加'),
			),
		),
		createElement('h2', {}, 'ToDo'),
		// どこまでスクロールしていても見えるよう、画面の下に固定する
		undoable?.isValid({todos, todoGroups}) && createElement(
			'div',
			{
				role: 'status',
				className: 'undo-bar',
			},
			// 長くても 1 行に収め、ページの最後が隠れないようにする（全文は title で見られる）
			createElement('span', {className: 'undo-bar-message', title: undoable.message}, undoable.message),
			' ',
			createElement('button', {
				onClick: () => {
					undoable.undo();
					setUndoable(undefined);
				},
			}, '元に戻す'),
			' ',
			createElement('button', {
				title: '閉じる',
				onClick: () => setUndoable(undefined),
			}, '×'),
		),
		createElement(
			EditModeTab, {
				checked: isTodoEditMode,
				onChange: setTodoEditMode,
			},
			createElement(
				Checkbox, {
					checked: isInputToDoFromClipboardEnabled,
					onChange: setInputToDoFromClipboardEnabled,
				},
				'クリップボードを貼り付けでToDoを入力する',
			),
			createElement(
				Checkbox, {
					checked: usingTodoGroup,
					onChange: setTodoGroup,
				},
				'グループで管理する',
			),
			createElement(
				Checkbox, {
					checked: usingTodoDeadline,
					onChange: setTodoDeadline,
				},
				'期限を管理する',
			),
			createElement(
				Checkbox, {
					checked: usingTodoEstimation,
					onChange: setTodoEstimation,
				},
				'見積もりを管理する',
			),
			(() => {
				const currentKey = currentRecord && todoKeyOf(currentRecord);
				/**
				 * @param {Todo[]} list
				 * @param {string} [listKey] グループ名。グループなしは undefined
				 */
				const createList = (list, listKey) => {
					if (list.length === 0) return createElement('ul', {}, createElement('li', {}, 'ToDoなし'));
					// グループごとの一覧では、計測したことのある ToDo のうち最後に計測した日時が新しいもの・計測したことがない ToDo・計測中の ToDo・
					// 期限切れか期限が近い ToDo（期限を管理するとき）・メモの URL のタブが開いている ToDo だけを表示し、残りは畳む。並び順は変えない
					// グループを使わないときは畳まずに全件表示する
					// 同じ分類・タイトルの ToDo は先頭の ToDo に集計されるので、先頭の日時を使う
					const lastWorkedAts = new Map(list.map(todo => [todo, todoWorkTimes[todoIndexByKey.get(todoKeyOf(todo))].lastWorkedAt]));
					const recentTodos = new Set(list.filter(todo => lastWorkedAts.get(todo) !== undefined)
						.toSorted((a, b) => lastWorkedAts.get(b) - lastWorkedAts.get(a)).slice(0, recentTodoCount));
					const collapsedList = !usingTodoGroup ? list : list.filter(todo => recentTodos.has(todo) || lastWorkedAts.get(todo) === undefined || todoKeyOf(todo) === currentKey
						|| (usingTodoDeadline && !!todo.deadline && todo.deadline < Date.now() + closeToDeadlineMs)
						|| (isUrlMemo(todo.memo) && openUrls.has(normalizeUrl(todo.memo))));
					const oldTodoCount = list.length - collapsedList.length;
					const isExpanded = expandedTodoLists.has(listKey);
					const visibleList = isExpanded ? list : collapsedList;
					return createElement('ul', {className: 'todo-list'}, visibleList.map((todo) => {
						const i = todos.indexOf(todo);
						const todoWorkTimeTatal = todoWorkTimes[i].total;
						const key = todoKeyOf(todo);
						const isCurrent = key === currentKey;
						const className = isCurrent ? 'current' : undefined;
						return createElement(
							'li',
							{
								key: i,
								className,
							},
							createElement(
								TodoRow,
								{
									todo,
									isTodoEditMode,
									usingTodoGroup,
									usingTodoDeadline,
									usingTodoEstimation,
									todos,
									todoGroups,
									saveTodo,
									finishAndAddRecord,
									types,
									todoWorkTimeTatal,
									isDuplicate: todoIndexByKey.get(key) !== i,
									showSubtotal: () => {
										const {todo: {type, title}, total, subtotalByDate} = todoWorkTimes[i];
										const byDate = [...subtotalByDate].map(([key, seconds]) => ({key, seconds}));
										setSubtotal({title: `${type}(${title})`, total, byDate});
										showSubtotalModalDialog();
									},
									onGroupChanged: onTodoGroupChanged,
								},
							),
						);
					}), oldTodoCount > 0 && createElement('li', {},
						createElement('button', {
							onClick: () => {
								const next = new Set(expandedTodoLists);
								if (isExpanded) next.delete(listKey);
								else next.add(listKey);
								setExpandedTodoLists(next);
							},
						}, isExpanded ? '古いToDoを隠す' : `古いToDoを表示（${oldTodoCount}件）`),
					));
				};
				if (usingTodoGroup) {
					const groupNothingValue = undefined;
					const groupdMap = Map.groupBy(todos, (({group}) => todoGroups.includes(group) ? group : groupNothingValue));
					return createElement(
						React.Fragment,
						{},
						[...todoGroups, groupNothingValue].map((group, groupIndex) => {
							return createElement(
								React.Fragment,
								{
									key: groupIndex,
								},
								createElement(
									'h3',
									{},
									group === groupNothingValue ? groupNothingName : group,
									(isTodoEditMode && group !== groupNothingValue) && createElement(React.Fragment, {},
										createElement('button', {
											onClick: () => {
												if (window.confirm(`グループ「${group}」を削除しますか？`)) {
													removeTodoGroup(group);
												}
											},
										}, '削除'),
										createElement('button', {
											onClick: () => {
												const newName = window.prompt(`グループ「${group}」の新しい名前`, group);
												if (!newName || newName === group) return;
												if (todoGroups.includes(newName)) {
													alert(`グループ「${newName}」は既に存在します`);
													return;
												}
												// ToDo はグループを名前で持つので、合わせて書き換えないと「(グループなし)」になる
												const groupTodos = todos.filter(todo => todo.group === group);
												groupTodos.forEach(todo => {
													todo.group = newName;
												});
												saveTodoGroupList(list => list.with(groupIndex, newName));
												if (groupTodos.length) saveTodo();
											},
										}, '名前変更'),
										createElement('button', {
											disabled: groupIndex === 0,
											onClick: () => {
												saveTodoGroupList(list => swapped(list, groupIndex, groupIndex - 1));
											},
										}, '上へ移動'),
										createElement('button', {
											disabled: groupIndex === todoGroups.length - 1,
											onClick: () => {
												saveTodoGroupList(list => swapped(list, groupIndex, groupIndex + 1));
											},
										}, '下へ移動'),
									),
								),
								createList(groupdMap.get(group) ?? [], group),
							);
						}),
					);
				}
				return createList(todos);
			})(),
			'※ ToDoごとの経過時間の集計には分類・タイトルのみを使用し、メモ / URLの違いを無視する',
			// TODO: 表示方法調整(グループ別対応？)
			usingTodoEstimation && createElement(
				'p',
				{},
				'残り時間: ',
				Formats.seconds(todoWorkTimes.reduce((acc, {todo, total}) => {
					return acc + calculateRemainingTime(todo, total);
				}, 0)),
			),
			usingTodoEstimation && createElement(
				'ul',
				{},
				[...Map.groupBy(todoWorkTimes, ({todo}) => todo.type).entries()].map(([type, sameTypeTodoWorkTimes]) => {
					const remainTime = sameTypeTodoWorkTimes.reduce((acc, {todo, total}) => {
						return acc + calculateRemainingTime(todo, total);
					}, 0);
					if (!remainTime) return null;
					return createElement('li', {key: type}, `${type}: ${Formats.seconds(remainTime)}`);
				}),
			),
			(isTodoEditMode && usingTodoGroup) && createElement(
				'form',
				{
					onSubmit: e => {
						e.preventDefault();
						if (todoGroups.includes(newTodoGroup)) {
							alert(`グループ「${newTodoGroup}」は既に存在します`);
							return;
						}
						addTodoGroup(newTodoGroup);
						setNewTodoGroup('');
					},
				},
				createElement(
					'input',
					{
						required: true,
						value: newTodoGroup,
						placeholder: 'グループ',
						onChange: e => {
							setNewTodoGroup(e.target.value);
						},
					},
				),
				createElement('button', {}, 'グループ追加'),
			),
			isTodoEditMode && createElement(
				'form',
				{
					onSubmit: e => {
						e.preventDefault();
						if (todoIndexByKey.has(todoKeyOf({type: newTodoType, title: newTodoTitle}))) {
							alert(`ToDo「${newTodoType}(${newTodoTitle || '-'})」は既に存在します`);
							return;
						}
						addTodo({
							type: newTodoType,
							title: newTodoTitle,
							memo: newTodoMemo,
						});
						setNewTodoTitle('');
						setNewTodoMemo('');
					},
				},
				createElement(
					'select',
					{
						required: true,
						value: newTodoType,
						onChange: e => {
							setNewTodoType(e.target.value);
						},
					},
					typesToNamesWithCurrent(types, '').map((type, i) => {
						return createElement('option', {
							key: i,
							value: type,
						}, type || '【分類】');
					}),
				),
				createElement(
					'input',
					{
						ref: newTodoTitleRef,
						value: newTodoTitle,
						placeholder: 'タイトル',
						size: titleSize,
						onChange: e => {
							setNewTodoTitle(e.target.value);
						},
					},
				),
				createElement(
					'input',
					{
						value: newTodoMemo,
						placeholder: 'メモ / URL',
						onChange: e => {
							setNewTodoMemo(e.target.value);
						},
					},
				),
				createElement('button', {}, 'ToDo追加'),
			),
		),
		createElement('h2', {}, '現在'),
		// 記録が替わったら入力欄を作り直し、前の記録への入力が新しい記録の入力欄に残らないようにする
		// 終了・再開は下の専用ボタンで行うので、行ごとの終了・再開ボタンは出さない (isEditable: false)
		currentRecord ? createElement(RecordView, {key: currentRecord.start, titleRef: currentTitleRef, types, record: currentRecord, save, editTime, isEditable: false, hideDate: true}) : '未開始',
		createElement(
			'button',
			{
				accessKey: stopAccessKey || undefined,
				disabled: !isRecording,
				onClick: () => {
					// FIXME: mutableをやめる
					currentRecord.finish();
					save();
				},
			},
			withAccessKey('終了', stopAccessKey),
		),
		createElement(
			'button',
			{
				accessKey: resumeAccessKey || undefined,
				disabled: !resumeTarget,
				title: resumeTarget ? `${resumeTarget.type} ${resumeTarget.title ?? ''}` : undefined,
				onClick: () => finishAndAddRecord(resumeTarget),
			},
			withAccessKey('一つ前を再開', resumeAccessKey),
		),
		createElement('h2', {}, '履歴'),
		createElement('ol', {}, list.map((record) => {
			return createElement(
				'li',
				{
					key: record.start,
				},
				createElement(RecordView, {types, record, save, editTime, finishAndAddRecord, hideDate: true}),
			);
		})),
		createElement('h2', {}, '集計結果'),
		createElement(
			'div',
			{
				className: 'sticky',
			},
			createElement(
				'input',
				{
					key: `start-${targetDateInputKey}`,
					type: 'date',
					defaultValue: Formats.ISODateString(targetDate),
					onChange: e => {
						if (e.target.validity.badInput) return;
						// valueAsNumber は UTC の 0:00 なので、ローカル時刻の 0:00 として読む
						const date = new Date(`${e.target.value}T00:00`);
						// 年を5桁以上入力したときなどは読めない
						if (Number.isNaN(date.getTime())) return;
						setTargetDate(date);
					},
				},
			),
			`(${targetDate.toLocaleString(undefined, {weekday: 'short'})})`,
			'～',
			createElement(
				'input',
				{
					key: `end-${targetDateInputKey}`,
					type: 'date',
					defaultValue: targetEndDate ? Formats.ISODateString(targetEndDate) : '',
					onChange: e => {
						if (e.target.validity.badInput) return;
						// 空にしたときは上限なし
						if (!e.target.value) return setTargetEndDate(undefined);
						const date = new Date(`${e.target.value}T00:00`);
						if (Number.isNaN(date.getTime())) return;
						setTargetEndDate(date);
					},
				},
			),
			targetEndDate && `(${targetEndDate.toLocaleString(undefined, {weekday: 'short'})})`,
			' ',
			createElement('button', {onClick: () => setTargetMonth(0)}, '今月'),
			createElement('button', {onClick: () => setTargetMonth(-1)}, '先月'),
			' ',
			createElement('button', {onClick: () => setTargetDay(new Date(), 0)}, '今日'),
			createElement('button', {onClick: () => setTargetDay(targetDate, -1)}, '前日'),
			createElement('button', {onClick: () => setTargetDay(targetDate, 1)}, '翌日'),
			createElement('br'),
			`勤務時間Total: ${Formats.seconds(totalWorkTimeSeconds)}`,
			' ',
			createElement('button', {
				onClick: () => {
					// 毎秒の再描画で集計し直さないよう、押したときだけ集計する
					// 計測中の記録の時間は描画時点から進んでいるので、各記録の時間はここで1回だけ求め、合計もそこから出す
					const items = targetWorkRecords.map(record => ({record, seconds: record.workTimeSeconds}));
					// 内訳は集計結果に合わせ、分類ごと。「同一タイトルで集約」のときはその下にタイトルごと
					/** @type{(function(TimeRecord): string)[]} */
					const keyOfs = [({type}) => type];
					if (isAggregationVisible) keyOfs.push(({title}) => title || '');
					// 日付は日付順のまま、各日の内訳だけ長い順にする
					const byDate = [...Map.groupBy(items, ({record}) => Formats.localeDateString(record.start))].map(([date, sameDateItems]) => {
						const children = sumWorkTimeSecondsBy(sameDateItems, keyOfs);
						return {key: date, seconds: children.reduce((acc, {seconds}) => acc + seconds, 0), children};
					});
					const total = byDate.reduce((acc, {seconds}) => acc + seconds, 0);
					setSubtotal({title: '日ごとの勤務時間', total, byDate});
					showSubtotalModalDialog();
				},
			}, '日ごとの合計'),
			createElement('br'),
			createElement(
				Checkbox, {
					checked: isDetailVisible,
					onChange: setDetailVisible,
				},
				'詳細を表示する',
			),
			createElement(
				Checkbox, {
					checked: hideNoTitleOrMemo,
					onChange: setHideNoTitleOrMemo,
					disabled: !isDetailVisible,
				},
				'タイトル・メモが存在しないものは省略',
			),
		),
		createElement('br'),
		createElement(
			Checkbox, {
				checked: isAggregationVisible,
				onChange: setAggregationVisible,
			},
			'同一タイトルで集約',
		),
		createElement('ul', {}, [...grouped.entries()].map(([type, records]) => {
			const workTimeSeconds = records.map(record => record.workTimeSeconds).reduce((a, b) => a + b, 0);
			return {
				type,
				records,
				workTimeSeconds,
			};
		}).sort((a, b) => {
			// 降順
			return b.workTimeSeconds - a.workTimeSeconds;
		}).map(({type, records, workTimeSeconds}) => {
			return createElement(
				'li',
				{
					key: type,
				},
				type,
				createElement('br'),
				// TODO: 日付別に集計結果を表示する
				`[${is勤務外(type) ? '勤務外のため割合計算対象外' : Formats.percent(workTimeSeconds / totalWorkTimeSeconds)}] ${Formats.seconds(workTimeSeconds)}`,
				isAggregationVisible && createElement(
					'ul',
					{},
					[...Map.groupBy(records, ({title}) => title || '').entries()].map(([title, sameTitleRecords]) => {
						const sameTitleWorkTimeSeconds = sameTitleRecords.map(record => record.workTimeSeconds).reduce((a, b) => a + b, 0);
						return {
							title,
							sameTitleRecords,
							sameTitleWorkTimeSeconds,
						};
					}).sort((a, b) => {
						// 降順
						return b.sameTitleWorkTimeSeconds - a.sameTitleWorkTimeSeconds;
					}).map(({title, sameTitleRecords, sameTitleWorkTimeSeconds}) => {
						return createElement(
							'li',
							{
								key: title,
							},
							`[${Formats.seconds(sameTitleWorkTimeSeconds)}] ${title}`,
							isDetailVisible && createElement('ol', {}, sameTitleRecords.map(record => {
								if (hideNoTitleOrMemo && !(record.title || record.memo)) return null;
								return createElement(
									'li',
									{
										key: record.start,
									},
									createElement(MemoRecordView, {types, record, save, editTime, isEditable: false, revision: allList}),
								);
							})),
						);
					}),
				),
				!isAggregationVisible && isDetailVisible && createElement('ol', {}, records.map(record => {
					if (hideNoTitleOrMemo && !(record.title || record.memo)) return null;
					return createElement(
						'li',
						{
							key: record.start,
						},
						createElement(MemoRecordView, {types, record, save, editTime, isEditable: false, revision: allList}),
					);
				})),
			);
		})),
		createElement('h2', {}, 'Stats'),
		createElement('ul', {},
			...[
				`履歴総数: ${allList.length}`,
				`ToDo総数: ${todos.length}`,
				`記録開始日: ${allList[0] ? Formats.localeDateString(allList[0].start) : '取得中'}`,
				`記録日数: ${recordedDayCount}`,
				'ストレージ: ' + (usage ? Formats.bytes(usage.bytesInUse) : '計算中'),
			].map(text => createElement('li', {}, text)),
		),
		createElement(
			EditTimeDialog,
			{},
			editTimeTarget && createElement(EditTimeForm, {
				key: editTimeTarget.key,
				record: editTimeTarget.record,
				prev: allList[editTimeTargetIndex - 1],
				next: allList[editTimeTargetIndex + 1],
				save,
				remove,
			}),
		),
		createElement(
			SubtotalDialog,
			{},
			createElement('h3', {}, subtotal?.title),
			subtotal && createElement('p', {}, `合計: ${Formats.seconds(subtotal.total)}`),
			subtotal && createElement(MemoWorkTimeTreeList, {tree: subtotal.byDate, ordered: true}),
		),
	);
};

ReactDOM
	// @ts-expect-error TS2339: Property 'createRoot' does not exist on type 'typeof import("$path_to/node_modules/@types/react-dom/index")'.
	// なぜか ReactDOM.createRoot が存在しない
	.createRoot(document.getElementById('app'))
	.render(createElement(App));
