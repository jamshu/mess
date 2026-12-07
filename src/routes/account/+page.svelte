<script>
	import { base } from '$app/paths';
	import { user, updateProfile } from '$lib/auth.js';
	import { unsubscribePush } from '$lib/push.js';
	import { toast } from '$lib/toast.js';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import { TriangleAlert, Building2, Mail, Camera, Zap, Send } from 'lucide-svelte';

	const SHORTCUTS = [
		{ name: 'Add Expense', url: 'https://www.icloud.com/shortcuts/2580d550640c4f15a007cf62b5aabe07', note: 'Dictate an expense to Siri — it opens the app pre-filled, ready to save.' },
		{ name: 'Show Balance', url: 'https://www.icloud.com/shortcuts/4c62db9f86e642319a7bd3c25cbe46f2', note: 'Opens the app to your balances at a glance.' }
	];

	// Telegram link. The browser is the only place we know who you are, so the
	// link starts here: mint a one-time code and hand it to the bot via t.me.
	let tg = $state({ loaded: false, linked: false, bot: '', url: '', code: '' });
	let tgBusy = $state(false);

	$effect(() => {
		if (tg.loaded) return;
		fetch(`${base}/api/telegram/link`)
			.then((r) => r.json())
			.then((d) => { tg = { ...tg, loaded: true, linked: !!d.linked, bot: d.bot || '' }; })
			.catch(() => { tg = { ...tg, loaded: true }; });
	});

	async function linkTelegram() {
		tgBusy = true;
		try {
			const res = await fetch(`${base}/api/telegram/link`, { method: 'POST' });
			const d = await res.json();
			if (!d.ok) throw new Error(d.error || 'Could not create a link');
			tg = { ...tg, url: d.url, code: d.code };
		} catch (e) {
			toast.error(e.message);
		} finally {
			tgBusy = false;
		}
	}

	async function unlinkTelegram() {
		tgBusy = true;
		try {
			const res = await fetch(`${base}/api/telegram/link`, { method: 'DELETE' });
			const d = await res.json();
			if (!d.ok) throw new Error(d.error || 'Could not unlink');
			tg = { ...tg, linked: false, url: '', code: '' };
			toast.success('Telegram disconnected');
		} catch (e) {
			toast.error(e.message);
		} finally {
			tgBusy = false;
		}
	}

	let password = $state('');
	let busy = $state(false);
	let error = $state('');

	// Profile edit. name syncs from the store until the user starts typing.
	let name = $state('');
	let nameEdited = $state(false);
	let avatarB64 = $state(undefined); // undefined = unchanged, string = new, '' = cleared
	let avatarPreview = $state(''); // data-URL for local preview
	let saving = $state(false);

	$effect(() => {
		if ($user && !nameEdited) name = $user.name ?? '';
	});

	const shownAvatar = $derived(
		avatarPreview || ($user?.avatar ? `data:image/png;base64,${$user.avatar}` : '')
	);

	function fileToBase64(file) {
		return new Promise((res, rej) => {
			const r = new FileReader();
			r.onload = () => res(String(r.result));
			r.onerror = rej;
			r.readAsDataURL(file);
		});
	}

	async function pickAvatar(e) {
		const file = e.target.files?.[0];
		if (!file) return;
		if (file.size > 5 * 1024 * 1024) {
			toast.error('Image too large (max 5MB)');
			return;
		}
		const dataUrl = await fileToBase64(file);
		avatarPreview = dataUrl;
		avatarB64 = dataUrl.split(',')[1] || '';
	}

	async function saveProfile() {
		const payload = {};
		if (name.trim() && name.trim() !== $user?.name) payload.name = name.trim();
		if (avatarB64 !== undefined) payload.avatar = avatarB64;
		if (!Object.keys(payload).length) {
			toast.error('Nothing to update');
			return;
		}
		saving = true;
		try {
			await updateProfile(payload);
			avatarB64 = undefined;
			avatarPreview = '';
			nameEdited = false;
			toast.success('Profile updated');
		} catch (e) {
			toast.error(e.message);
		} finally {
			saving = false;
		}
	}

	async function deleteAccount() {
		if (!password) {
			error = 'Enter your password to confirm.';
			return;
		}
		busy = true;
		error = '';
		try {
			// drop this device's push subscription while the session still works —
			// it survives page reloads and would hide the bell for the next account
			await unsubscribePush().catch(() => {});
			const res = await fetch(`${base}/api/account`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ password })
			});
			const d = await res.json();
			if (!d.ok) throw new Error(d.error);
			// full reload clears all client state and lands on login
			location.href = `${base}/login`;
		} catch (e) {
			error = e.message;
			busy = false;
		}
	}
</script>

<div class="head-row">
	<h1>Account</h1>
</div>

<div class="card info-card">
	<label class="avatar-edit" title="Change photo">
		{#if shownAvatar}
			<img class="avatar avatar-img" src={shownAvatar} alt="Your avatar" />
		{:else}
			<div class="avatar">{($user?.name || '?').trim().charAt(0).toUpperCase()}</div>
		{/if}
		<span class="avatar-cam"><Camera size={14} /></span>
		<input type="file" accept="image/*" onchange={pickAvatar} hidden />
	</label>
	<div class="info-lines">
		<strong>{$user?.name}</strong>
		<div class="info-line"><Mail size={14} /> {$user?.email}</div>
		<div class="info-line">
			<Building2 size={14} /> {$user?.companyName}
			<span class="chip chip--accent">{$user?.role === 'admin' ? 'admin' : 'member'}</span>
		</div>
	</div>
</div>

<div class="card edit-card">
	<label class="field-label" for="display-name">Display name</label>
	<input
		id="display-name"
		class="input"
		bind:value={name}
		oninput={() => (nameEdited = true)}
		placeholder="Your name"
		autocomplete="name"
	/>
	<div class="row">
		<button class="btn btn--primary" onclick={saveProfile} disabled={saving}>
			{saving ? 'Saving…' : 'Save changes'}
		</button>
	</div>
</div>

<div class="section-title"><Zap size={15} /> Siri Shortcuts</div>
<div class="card sc-card">
	<p class="muted" style="margin:0 0 12px;">
		Add these to Apple Shortcuts on your iPhone to run them by voice or from your Home Screen.
	</p>
	{#each SHORTCUTS as sc}
		<a class="btn btn--secondary sc-btn" href={sc.url} target="_blank" rel="noopener">
			<Zap size={14} /> Add “{sc.name}” to Shortcuts
		</a>
		<p class="sc-note">{sc.note}</p>
	{/each}
</div>

<div class="section-title"><Send size={15} /> Telegram bot</div>
<div class="card sc-card">
	{#if !tg.bot && tg.loaded}
		<p class="sc-note" style="margin-bottom:0;">
			No bot is configured for this deployment yet.
		</p>
	{:else if tg.linked}
		<p class="muted" style="margin:0 0 12px;">
			Connected. In Telegram use <strong>/a</strong> to add an expense,
			<strong>/e</strong> to edit one and <strong>/b</strong> for balances.
		</p>
		<button class="btn btn--secondary sc-btn" onclick={unlinkTelegram} disabled={tgBusy}>
			Disconnect Telegram
		</button>
	{:else if tg.url}
		<p class="muted" style="margin:0 0 12px;">
			Open this link in Telegram to finish. It works once and expires in 10 minutes.
		</p>
		<a class="btn btn--secondary sc-btn" href={tg.url} target="_blank" rel="noopener">
			<Send size={14} /> Open @{tg.bot}
		</a>
		<p class="sc-note">
			Or message the bot <code>/start {tg.code}</code> yourself.
		</p>
	{:else}
		<p class="muted" style="margin:0 0 12px;">
			Add expenses from chat: <strong>/a tea 250</strong> — it asks who paid and how to split.
		</p>
		<button class="btn btn--secondary sc-btn" onclick={linkTelegram} disabled={tgBusy || !tg.loaded}>
			<Send size={14} /> {tgBusy ? 'Creating…' : 'Link Telegram'}
		</button>
	{/if}
</div>

<div class="section-title"><TriangleAlert size={15} /> Danger zone</div>
<div class="card danger-card">
	<p class="muted" style="margin:0 0 12px;">
		Deleting your account is permanent. Your expenses, their comments, your comments on other
		expenses, your settlements, and your expense groups are all deleted and cannot be recovered.
		Settle up first — you stay listed as payer/participant on other people's expenses.
	</p>
	<input
		class="input"
		type="password"
		placeholder="Confirm with your password"
		bind:value={password}
		autocomplete="current-password"
	/>
	{#if error}<p class="error-text">{error}</p>{/if}
	<div class="row">
		<ConfirmButton
			label={busy ? 'Deleting…' : 'Delete my account'}
			confirmLabel="Permanently delete everything?"
			onconfirm={deleteAccount}
		/>
	</div>
</div>

<style>
	.head-row {
		margin: var(--space-2) 0 var(--space-4);
	}
	.info-card {
		display: flex;
		align-items: center;
		gap: var(--space-4);
		padding: var(--space-4);
	}
	.avatar {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 48px;
		height: 48px;
		flex-shrink: 0;
		border-radius: 50%;
		background: var(--accent);
		color: var(--on-accent);
		font-size: 1.2rem;
		font-weight: 650;
	}
	.avatar-img {
		object-fit: cover;
	}
	.avatar-edit {
		position: relative;
		cursor: pointer;
		flex-shrink: 0;
		line-height: 0;
	}
	.avatar-cam {
		position: absolute;
		right: -2px;
		bottom: -2px;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 20px;
		height: 20px;
		border-radius: 50%;
		background: var(--surface);
		border: 1px solid var(--border);
		color: var(--text-dim);
	}
	.edit-card {
		padding: var(--space-4);
		margin-top: var(--space-3);
	}
	.field-label {
		display: block;
		font-size: var(--fs-sm);
		color: var(--text-dim);
		margin-bottom: var(--space-2);
	}
	.info-lines {
		display: flex;
		flex-direction: column;
		gap: 5px;
		min-width: 0;
	}
	.info-lines strong {
		font-size: var(--fs-lg);
	}
	.info-line {
		display: flex;
		align-items: center;
		gap: 7px;
		font-size: var(--fs-sm);
		color: var(--text-dim);
	}
	.info-line :global(svg) {
		color: var(--text-faint);
	}
	.sc-card {
		padding: var(--space-4);
	}
	.sc-btn {
		width: 100%;
		justify-content: center;
		margin-bottom: 6px;
	}
	.sc-note {
		margin: 0 0 14px;
		font-size: var(--fs-xs);
		color: var(--text-dim);
	}
	.sc-note:last-child {
		margin-bottom: 0;
	}
	.danger-card {
		padding: var(--space-4);
		border-color: color-mix(in srgb, var(--red) 40%, var(--border));
		background: color-mix(in srgb, var(--red) 4%, var(--surface));
	}
	.row {
		display: flex;
		justify-content: flex-end;
		margin-top: var(--space-3);
	}
</style>
