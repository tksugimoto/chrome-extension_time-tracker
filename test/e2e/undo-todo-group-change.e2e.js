// ToDo のグループを変えたら、何をどこへ移したかを画面の下に出し、元に戻せることを確かめる
//   - 移動先で古い ToDo として畳まれるときも、移動先の一覧は開かない（帯の文で移動先がわかる）
//   - 「元に戻す」で元のグループへ戻し、「×」では戻さずに閉じる
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {launchExtension, readStorage, resetStorage} from './extension.js';
import {groupRecordsByKey} from '../../chrome-extension/record-storage.js';

/** グループのプルダウンは、フォーカスしてから選択肢を作るので、人と同じくフォーカスしてから選ぶ */
const selectGroup = async (select, value) => {
	await select.focus();
	await select.selectOption(value);
};

test('ToDo のグループの変更を元に戻せる', async () => {
	const {ctx, base, errors} = await launchExtension();
	const now = Date.now();
	const day = 24 * 3600e3;
	const record = (title, start) => ({type: '開発', title, start, end: start + 60e3});
	// B には最近計測した ToDo が 5 件あるので、10 日前に計測した「移す」は B では古い ToDo として畳まれる
	const records = [
		record('移す', now - 10 * day),
		...['b1', 'b2', 'b3', 'b4', 'b5'].map((title, i) => record(title, now - (i + 2) * 60e3)),
	];
	const items = {
		type: [{name: '開発'}],
		todo: [
			{type: '開発', title: '移す', group: 'A'},
			...['b1', 'b2', 'b3', 'b4', 'b5'].map(title => ({type: '開発', title, group: 'B'})),
		],
		'todo-group': ['A', 'B'],
		'setting.use-todo-group': true,
		...Object.fromEntries(groupRecordsByKey(records)),
	};

	const page = await ctx.newPage();
	await page.goto(`${base}/main.html`);
	await resetStorage(page, items);
	await page.reload();
	await page.locator('h3', {hasText: 'B'}).waitFor();
	// ToDo 側の編集モード（2つ目のタブ）
	await page.getByRole('button', {name: '編集モード'}).nth(1).click();

	const bar = page.getByRole('status');
	const message = bar.locator('span');
	const row = page.locator('li', {has: page.locator('input[value="移す"]')});
	const groupSelect = row.locator('select').first();
	/** 「移す」が表示されている一覧の見出し。表示されていなければ null */
	const shownUnder = () => page.evaluate(() => {
		const input = [...document.querySelectorAll('input')].find(input => input.value === '移す');
		return input?.closest('ul').previousElementSibling.firstChild.textContent ?? null;
	});
	const storedGroup = async () => (await readStorage(page)).todo[0].group;

	assert.equal(await bar.count(), 0);
	assert.equal(await shownUnder(), 'A');

	// A → B: 移動先で畳まれても開かない
	await selectGroup(groupSelect, 'B');
	await bar.waitFor();
	assert.equal(await message.innerText(), '「開発(移す)」を「A」から「B」へ移動しました');
	assert.equal(await storedGroup(), 'B');
	assert.equal(await shownUnder(), null);
	assert.equal(await page.getByRole('button', {name: '古いToDoを表示（1件）'}).count(), 1);

	// 元に戻す
	await bar.getByRole('button', {name: '元に戻す'}).click();
	assert.equal(await bar.count(), 0);
	assert.equal(await storedGroup(), 'A');
	assert.equal(await shownUnder(), 'A');

	// グループなしへ移して、× で閉じる（戻さない）
	await selectGroup(groupSelect, '');
	assert.equal(await message.innerText(), '「開発(移す)」を「A」から「(グループなし)」へ移動しました');
	await bar.getByRole('button', {name: '×'}).click();
	assert.equal(await bar.count(), 0);
	assert.equal(await storedGroup(), undefined);
	assert.equal(await shownUnder(), '(グループなし)');

	assert.deepEqual(errors, []);
});

test('戻すと別の変更を壊すときは「元に戻す」を出さない', async () => {
	const {ctx, base, errors} = await launchExtension();
	const page = await ctx.newPage();
	let promptAnswer = '';
	page.on('dialog', d => d.type() === 'prompt' ? d.accept(promptAnswer) : d.accept());
	await page.goto(`${base}/main.html`);
	await resetStorage(page, {
		type: [{name: '開発'}],
		todo: [{type: '開発', title: 'x', group: 'A'}, {type: '開発', title: 'y', group: 'A'}],
		'todo-group': ['A', 'B'],
		'setting.use-todo-group': true,
	});
	await page.reload();
	await page.locator('h3', {hasText: 'B'}).waitFor();
	await page.getByRole('button', {name: '編集モード'}).nth(1).click();
	const bar = page.getByRole('status');
	const message = bar.locator('span');
	const rowOf = title => page.locator('li', {has: page.locator(`input[value="${title}"]`)});

	// 移動元のグループの名前を変えたら出さない（戻すと、なくなった名前のグループに入る）
	await selectGroup(rowOf('x').locator('select').first(), 'B');
	await bar.waitFor();
	promptAnswer = 'A2';
	await page.locator('h3', {hasText: 'A'}).getByRole('button', {name: '名前変更'}).click();
	await bar.waitFor({state: 'detached'});

	// 移した ToDo を消したら出さない
	await selectGroup(rowOf('y').locator('select').first(), 'B');
	await bar.waitFor();
	await rowOf('y').getByRole('button', {name: '削除'}).click();
	await bar.waitFor({state: 'detached'});

	// 同じ ToDo をもう一度移したら、最後の移動を出す
	await selectGroup(rowOf('x').locator('select').first(), '');
	assert.equal(await message.innerText(), '「開発(x)」を「B」から「(グループなし)」へ移動しました');
	await selectGroup(rowOf('x').locator('select').first(), 'A2');
	assert.equal(await message.innerText(), '「開発(x)」を「(グループなし)」から「A2」へ移動しました');

	assert.deepEqual(errors, []);
});

test('グループ一覧にない名前のグループも、そのまま戻す', async () => {
	const {ctx, base, errors} = await launchExtension();
	const page = await ctx.newPage();
	await page.goto(`${base}/main.html`);
	// 以前に消したグループ「X」を持つ ToDo（「(グループなし)」に表示される）
	await resetStorage(page, {
		type: [{name: '開発'}],
		todo: [{type: '開発', title: 'x', group: 'X'}],
		'todo-group': ['A', 'B'],
		'setting.use-todo-group': true,
	});
	await page.reload();
	await page.locator('h3', {hasText: 'B'}).waitFor();
	await page.getByRole('button', {name: '編集モード'}).nth(1).click();
	const bar = page.getByRole('status');
	await selectGroup(page.locator('li', {has: page.locator('input[value="x"]')}).locator('select').first(), 'A');
	assert.equal(await bar.locator('span').innerText(), '「開発(x)」を「(グループなし)」から「A」へ移動しました');
	await bar.getByRole('button', {name: '元に戻す'}).click();
	assert.equal((await readStorage(page)).todo[0].group, 'X');

	assert.deepEqual(errors, []);
});

test('ToDo の名前が長く幅が狭くても、表示は 1 行でページの最後を隠さない', async () => {
	const {ctx, base, errors} = await launchExtension({viewport: {width: 600, height: 600}});
	const page = await ctx.newPage();
	const title = '長いタイトル'.repeat(10);
	await page.goto(`${base}/main.html`);
	await resetStorage(page, {
		type: [{name: '開発'}],
		todo: [{type: '開発', title, group: 'A'}],
		'todo-group': ['A', 'B'],
		'setting.use-todo-group': true,
	});
	await page.reload();
	await page.locator('h3', {hasText: 'B'}).waitFor();
	await page.getByRole('button', {name: '編集モード'}).nth(1).click();
	await selectGroup(page.locator('li', {has: page.locator(`input[value="${title}"]`)}).locator('select').first(), 'B');
	const bar = page.getByRole('status');
	await bar.waitFor();
	const {barHeight, paddingBottom, buttonsVisible} = await bar.evaluate(bar => ({
		barHeight: bar.getBoundingClientRect().height,
		paddingBottom: parseFloat(getComputedStyle(document.body).paddingBottom),
		buttonsVisible: [...bar.querySelectorAll('button')].every(button => button.getBoundingClientRect().right <= window.innerWidth),
	}));
	assert.ok(barHeight <= paddingBottom, `${barHeight} > ${paddingBottom}`);
	assert.ok(buttonsVisible);
	// 全文は title で見られる
	assert.match(await bar.locator('span').getAttribute('title'), new RegExp(title));

	assert.deepEqual(errors, []);
});
