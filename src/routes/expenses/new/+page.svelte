<script>
	import { onMount } from 'svelte';
	import { base } from '$app/paths';
	import { page } from '$app/stores';
	import { goto } from '$app/navigation';
	import { user } from '$lib/auth.js';
	import { odooClient } from '$lib/odoo.js';
	import { toast } from '$lib/toast.js';
	import { fmt } from '$lib/money.js';
	import Skeleton from '$lib/components/Skeleton.svelte';
	import { resizeImage } from '$lib/media.js';
	import { ArrowLeft, Users, Check, Paperclip, X } from 'lucide-svelte';
	import { CATEGORIES, today, parseAmount, matchCategory, cleanDesc, wantsOwnSplit } from '$lib/parse.js';
	import { splitShares, splitSharesRounded, daysInMonth, SPLIT_FIELDS } from '$lib/balance.js';


	let members = $state([]); // [{id,name}] incl. self
	let groups = $state([]);
	let loading = $state(true);
	let saving = $state(false);
	let editingId = $state(null);
	let f = $state(newForm());
	let billFile = $state(null);

	// Stored weights come back as a JSON string keyed by uid. Unreadable JSON
	// just means "no overrides" — never a broken form.
	function parseStay(raw) {
		try {
			const o = JSON.parse(raw || '{}');
			return o && typeof o === 'object' ? o : {};
		} catch {
			return {};
		}
	}

	function newForm() {
		return {
			desc: '',
			amount: '',
			category: '',
			date: today(),
			payerId: null,
			people: new Set(),
			groupIds: new Set(),
			// Weighted split, for the rare month where someone was only here part
			// of the time. Off by default; `stay` holds whatever the user typed,
			// keyed by uid, and a missing/blank entry means "here all month".
			weighted: false,
			splitMode: 'days',
			stay: {}
		};
	}

	// resolved equal-split participants = picked people ∪ members of picked groups
	let participantIds = $derived.by(() => {
		const set = new Set(f.people);
		for (const gid of f.groupIds) {
			const g = groups.find((x) => x.id === gid);
			for (const m of g?.x_studio_member_ids || []) set.add(m);
		}
		return [...set];
	});
	let nameOf = $derived((id) => members.find((m) => m.id === id)?.name || `#${id}`);

	// Days in the month the expense is dated — the denominator for "15 days".
	let monthDays = $derived(daysInMonth(f.date || today()));
	let fullStay = $derived(f.splitMode === 'percent' ? 100 : monthDays);

	// uid -> weight, mirroring parseSplit() but reading the live form.
	let weights = $derived.by(() => {
		if (!f.weighted) return null;
		const w = new Map();
		for (const id of participantIds) {
			const raw = f.stay[id];
			const n = Number(raw);
			const usable = raw !== '' && raw != null && Number.isFinite(n) && n >= 0;
			w.set(id, usable ? Math.min(n, fullStay) / fullStay : 1);
		}
		return w;
	});

	// Rounded so the preview the user is checking actually adds up to the total.
	let preview = $derived(
		splitSharesRounded(Number(f.amount) || 0, participantIds, weights)
	);

	onMount(async () => {
		try {
			const res = await fetch(`${base}/api/org/users`);
			const d = await res.json();
			const me = $user ? [{ id: $user.uid, name: `${$user.name} (you)` }] : [];
			members = [...me, ...(d.ok ? d.users : [])];
			groups = await odooClient.searchRecords([], ['x_name', 'x_studio_member_ids', 'x_studio_is_default'], 'groups', {
				order: 'x_name asc'
			});

			const editId = Number($page.url.searchParams.get('edit'));
			if (editId) {
				const [ex] = await odooClient.searchRecords(
					[['id', '=', editId]],
					['x_name', 'x_studio_amount', 'x_studio_category', 'x_studio_date', 'x_studio_payer_id', 'x_studio_participant_ids', ...SPLIT_FIELDS],
					'expenses'
				);
				if (!ex) throw new Error('Expense not found');
				editingId = editId;
				// Groups aren't stored on the expense, so editing works on individual people.
				f = {
					desc: ex.x_name || '',
					amount: String(ex.x_studio_amount ?? ''),
					category: ex.x_studio_category || '',
					date: ex.x_studio_date || today(),
					payerId: ex.x_studio_payer_id?.[0] ?? null,
					people: new Set(ex.x_studio_participant_ids || []),
					groupIds: new Set(),
					weighted: !!ex.x_studio_is_percentage_wise,
					splitMode: ex.x_studio_split_mode === 'percent' ? 'percent' : 'days',
					stay: parseStay(ex.x_studio_split_values)
				};
			} else {
				editingId = null;
				f = newForm();
				f.payerId = $user?.uid ?? null;
				if ($user) f.people = new Set([$user.uid]);
				const def = groups.find((g) => g.x_studio_is_default);
				if (def) f.groupIds = new Set([def.id]);
				applyQuery($page.url.searchParams);
			}
		} catch (e) {
			toast.error(e.message);
		} finally {
			loading = false;
		}
	});

	// Siri Shortcut deep-link: prefill amount + category + description from
	// ?q=<dictated phrase> or explicit params. Split stays the default (group).
	function applyQuery(sp) {
		const q = sp.get('q') || '';
		if (q) {
			const amt = parseAmount(q);
			if (amt != null) f.amount = String(amt);
			f.category = matchCategory(q);
			f.desc = cleanDesc(q);
			// "split on me" / "own" / "myself" → personal expense, only me
			if (wantsOwnSplit(q)) {
				f.people = new Set($user ? [$user.uid] : []);
				f.groupIds = new Set();
			}
		}
		// explicit params win over the parsed phrase
		if (sp.get('amount')) f.amount = sp.get('amount');
		if (sp.get('category')) f.category = matchCategory(sp.get('category')) || sp.get('category');
		if (sp.get('desc')) f.desc = sp.get('desc');
		// opt-in auto-submit — off by default so a mis-parse never posts silently
		if (sp.get('go') === '1') queueMicrotask(() => save(new Event('submit')));
	}

	function autofocus(node) { node.focus(); }

	function togglePerson(id) {
		const s = new Set(f.people);
		s.has(id) ? s.delete(id) : s.add(id);
		f.people = s;
	}

	function setStay(id, value) {
		f.stay = { ...f.stay, [id]: value }; // reassign: runes don't track mutation
	}

	// Switching days <-> percent would silently reinterpret every number typed
	// (15 days vs 15%), so start clean rather than convert behind their back.
	function setSplitMode(mode) {
		if (f.splitMode === mode) return;
		f.splitMode = mode;
		f.stay = {};
	}

	function toggleGroup(id) {
		const s = new Set(f.groupIds);
		s.has(id) ? s.delete(id) : s.add(id);
		f.groupIds = s;
	}

	// Enter advances through the fields in DOM order, then submits from the last one.
	function fieldEnterNext(e) {
		if (e.key !== 'Enter') return;
		const t = e.target;
		if (!(t.tagName === 'INPUT' || t.tagName === 'SELECT')) return;
		e.preventDefault();
		const fields = [...t.form.querySelectorAll('input,select')];
		const next = fields[fields.indexOf(t) + 1];
		if (next) next.focus();
		else t.form.requestSubmit(); // last field → submit
	}

	// Drop blanks and full-month entries so the stored JSON stays small and an
	// expense that is weighted "on paper" but equal in fact reads as equal.
	function stayPayload() {
		const out = {};
		for (const id of participantIds) {
			const raw = f.stay[id];
			const n = Number(raw);
			if (raw === '' || raw == null || !Number.isFinite(n) || n < 0) continue;
			if (n >= fullStay) continue;
			out[id] = n;
		}
		return out;
	}

	async function save(e) {
		e.preventDefault();
		const amount = Number(f.amount);
		if (!f.desc.trim()) return toast.error('Add a description');
		if (!(amount > 0)) return toast.error('Enter an amount');
		if (!f.payerId) return toast.error('Pick who paid');
		if (participantIds.length === 0) return toast.error('Pick at least one participant');
		saving = true;
		const values = {
			x_name: f.desc.trim(),
			x_studio_amount: amount,
			x_studio_category: f.category.trim() || false,
			x_studio_date: f.date || today(),
			x_studio_payer_id: Number(f.payerId),
			x_studio_participant_ids: [[6, 0, participantIds]],
			x_studio_is_percentage_wise: f.weighted,
			x_studio_split_mode: f.weighted ? f.splitMode : false,
			// Only the people who actually differ; everyone else defaults to a
			// full month on read. The server re-validates this (expenseWrite.js).
			x_studio_split_values: f.weighted ? JSON.stringify(stayPayload()) : false
		};
		try {
			let id = editingId;
			if (editingId) {
				await odooClient.updateRecord(editingId, values, 'expenses');
				if (billFile) await uploadBill(editingId, billFile);
				toast.success('Expense updated');
			} else {
				id = await odooClient.createRecord(values, 'expenses');
				if (billFile) await uploadBill(id, billFile);
				toast.success('Expense added');
			}
			goto(`${base}/expense/${id}`);
		} catch (err) {
			toast.error(err.message);
		} finally {
			saving = false;
		}
	}

	async function uploadBill(expenseId, file) {
		let dataBase64, mime, name;
		if (file.type.startsWith('image/')) {
			const r = await resizeImage(file);
			dataBase64 = r.dataBase64;
			mime = r.mime;
			name = 'bill.jpg';
		} else {
			dataBase64 = await fileToBase64(file);
			mime = file.type || 'application/pdf';
			name = file.name || 'bill.pdf';
		}
		const res = await fetch(`${base}/api/expenses/${expenseId}/attachments`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, mime, dataBase64 }),
			signal: AbortSignal.timeout(20000)
		}).catch((err) => {
			if (err instanceof TypeError || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
				throw new Error('Connection problem — please try again');
			}
			throw err;
		});
		// read as text first: a truncated/edge error response isn't always JSON
		const d = await res.json().catch(() => null);
		if (!res.ok || !d?.ok) throw new Error(d?.error || `Bill upload failed (${res.status})`);
	}

	function fileToBase64(file) {
		return new Promise((resolve, reject) => {
			const fr = new FileReader();
			fr.onload = () => resolve(String(fr.result).split(',')[1]);
			fr.onerror = () => reject(new Error('Could not read file'));
			fr.readAsDataURL(file);
		});
	}
</script>

<a href="{base}/expenses" class="back"><ArrowLeft size={16} /> Expenses</a>
<h1>{editingId ? 'Edit expense' : 'Add expense'}</h1>

{#if loading}
	<div class="card" style="margin-top:var(--space-4)">
		<Skeleton h="1rem" w="40%" /><div style="margin-top:12px"><Skeleton h="2rem" w="100%" /></div>
		<div style="margin-top:12px"><Skeleton h="2rem" w="100%" /></div>
	</div>
{:else}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<form onsubmit={save} onkeydown={fieldEnterNext} class="form">
		<label class="label" for="desc">Description</label>
		<input id="desc" class="input" placeholder="Dinner, groceries…" bind:value={f.desc} use:autofocus />

		<div class="two">
			<div>
				<label class="label" for="amt">Amount</label>
				<input id="amt" class="input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" bind:value={f.amount} />
			</div>
			<div>
				<label class="label" for="date">Date</label>
				<input id="date" class="input" type="date" bind:value={f.date} />
			</div>
		</div>

		<label class="label" for="cat">Category <span class="opt">optional</span></label>
		<select id="cat" class="select" bind:value={f.category}>
			<option value="">No category</option>
			{#each CATEGORIES as c}<option value={c}>{c}</option>{/each}
		</select>

		<label class="label" for="payer">Who paid</label>
		<select id="payer" class="select" bind:value={f.payerId}>
			{#each members as m (m.id)}<option value={m.id}>{m.name}</option>{/each}
		</select>

		<div class="label">Split between</div>
		<div class="picker">
			{#each members as m (m.id)}
				{@const on = f.people.has(m.id)}
				<button type="button" class="chip {on ? 'chip--accent' : ''}" onclick={() => togglePerson(m.id)}>
					{#if on}<Check size={13} />{/if}{m.name}
				</button>
			{/each}
		</div>
		{#if groups.length}
			<div class="label">…or add a group</div>
			<div class="picker">
				{#each groups as g (g.id)}
					{@const on = f.groupIds.has(g.id)}
					<button type="button" class="chip {on ? 'chip--green' : ''}" onclick={() => toggleGroup(g.id)}>
						{#if on}<Check size={13} />{/if}<Users size={12} /> {g.x_name}
					</button>
				{/each}
			</div>
		{/if}

		{#if participantIds.length > 1}
			<div class="label">Stay</div>
			<div class="picker">
				<button type="button" class="chip {f.weighted ? '' : 'chip--accent'}" onclick={() => (f.weighted = false)}>
					{#if !f.weighted}<Check size={13} />{/if} Everyone, all month
				</button>
				<button type="button" class="chip {f.weighted ? 'chip--accent' : ''}" onclick={() => (f.weighted = true)}>
					{#if f.weighted}<Check size={13} />{/if} Someone stayed part of it
				</button>
			</div>
		{/if}

		{#if f.weighted && participantIds.length > 1}
			<div class="label">Count by</div>
			<div class="picker">
				<button type="button" class="chip {f.splitMode === 'days' ? 'chip--accent' : ''}" onclick={() => setSplitMode('days')}>
					Days
				</button>
				<button type="button" class="chip {f.splitMode === 'percent' ? 'chip--accent' : ''}" onclick={() => setSplitMode('percent')}>
					Percent
				</button>
			</div>

			<div class="stays">
				{#each participantIds as pid (pid)}
					{@const w = weights?.get(pid) ?? 1}
					<div class="stay-row">
						<span class="stay-name">{nameOf(pid)}</span>
						<input
							class="input stay-input"
							type="number"
							min="0"
							max={fullStay}
							step={f.splitMode === 'percent' ? 1 : 1}
							inputmode="numeric"
							placeholder={String(fullStay)}
							value={f.stay[pid] ?? ''}
							oninput={(e) => setStay(pid, e.currentTarget.value)}
						/>
						<span class="stay-unit">{f.splitMode === 'percent' ? '%' : `of ${monthDays}`}</span>
						<span class="stay-share">{fmt(preview.get(pid) || 0)}</span>
					</div>
				{/each}
			</div>
			<p class="stay-hint">
				Leave blank for the whole month. A shorter stay pays less and the rest is shared by everyone else.
			</p>
		{/if}

		<div class="split-note">
			{#if !participantIds.length}
				Pick at least one person or a group.
			{:else if f.weighted && participantIds.length > 1}
				Splits <strong>{fmt(Number(f.amount) || 0)}</strong> across
				<strong>{participantIds.length}</strong>:
				{participantIds.map((id) => `${nameOf(id)} ${fmt(preview.get(id) || 0)}`).join(' · ')}
			{:else}
				Splits {fmt(Number(f.amount) / participantIds.length || 0)} each across
				<strong>{participantIds.length}</strong>: {participantIds.map(nameOf).join(', ')}
			{/if}
		</div>

		<label class="label">Bill / receipt <span class="opt">optional</span></label>
		{#if billFile}
			<div class="file-chip">
				<Paperclip size={14} /> {billFile.name}
				<button type="button" class="x" onclick={() => (billFile = null)} aria-label="Remove"><X size={14} /></button>
			</div>
		{:else}
			<input class="input" type="file" accept="image/*,application/pdf" onchange={(e) => (billFile = e.target.files?.[0] || null)} />
		{/if}

		<button class="btn btn--primary btn--block" disabled={saving} style="margin-top:16px;">
			{saving ? 'Saving…' : editingId ? 'Save changes' : 'Add expense'}
		</button>
	</form>
{/if}

<style>
	.back {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--text-dim);
		text-decoration: none;
		font-size: var(--fs-sm);
		font-weight: 550;
		margin-bottom: var(--space-3);
	}
	.back:hover { color: var(--text); }
	h1 { margin-bottom: var(--space-5); }
	.form { display: flex; flex-direction: column; max-width: 560px; }
	.two { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-3); }
	.opt { font-weight: 400; color: var(--text-dim); text-transform: none; letter-spacing: 0; }
	.picker { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.picker .chip { cursor: pointer; }
	.stays { display: flex; flex-direction: column; gap: var(--space-2); }
	.stay-row { display: flex; align-items: center; gap: var(--space-2); }
	.stay-name { flex: 1; font-size: var(--fs-sm); }
	.stay-input { width: 5.5rem; flex: none; }
	.stay-unit { width: 4.5rem; font-size: var(--fs-xs); color: var(--text-faint); }
	.stay-share { min-width: 5.5rem; text-align: right; font-size: var(--fs-sm); color: var(--text-dim); }
	.stay-hint {
		margin: var(--space-2) 0 0;
		font-size: var(--fs-xs);
		color: var(--text-faint);
		line-height: 1.5;
	}
	.split-note {
		margin-top: var(--space-3);
		font-size: var(--fs-xs);
		color: var(--text-dim);
		background: var(--surface-2);
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		padding: var(--space-3);
		line-height: 1.5;
	}
	.file-chip {
		display: inline-flex; align-items: center; gap: 6px;
		font-size: var(--fs-sm);
		background: var(--surface-2); border: 1px solid var(--border);
		border-radius: var(--radius-sm); padding: 6px 10px;
	}
	.file-chip .x { display: inline-flex; color: var(--text-dim); margin-left: 4px; }
	.btn--block { width: 100%; justify-content: center; }
</style>
