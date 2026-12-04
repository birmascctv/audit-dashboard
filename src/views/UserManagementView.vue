<script setup>
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '../composables/useAuth.js';
import { authFetchJson } from '../services/authFetch.js';

const { currentUser, logout } = useAuth();
const router = useRouter();
const users = ref([]);
const notifications = ref([]);
const unreadCount = ref(0);
const error = ref('');
const message = ref('');
const busy = ref(false);
const create = ref({ username: '', password: '', confirmPassword: '', role: 'auditor' });
const reset = ref(null);
const resetPassword = ref('');
const resetConfirm = ref('');
const roles = [
  { value: 'auditor', label: 'Auditor — audit and upload' },
  { value: 'admin', label: 'Admin — sales' },
  { value: 'superadmin', label: 'Superadmin — audit and sales, stock read-only' },
  { value: 'owner', label: 'Owner — audit, stock and sales' },
];

async function load() {
  try {
    const [accountData, notices] = await Promise.all([authFetchJson('/api/account/users'), authFetchJson('/api/account/notifications')]);
    users.value = accountData.users;
    notifications.value = notices.notifications;
    unreadCount.value = notices.unreadCount;
    window.dispatchEvent(new Event('account-notifications-changed'));
  } catch (err) { error.value = err.message; }
}
async function request(path, method, body, success, reload = true) {
  error.value = ''; message.value = ''; busy.value = true;
  try {
    await authFetchJson(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    message.value = success;
    if (reload) await load();
    return true;
  } catch (err) { error.value = err.message; return false; }
  finally { busy.value = false; }
}
async function createUser() {
  if (await request('/api/account/users', 'POST', create.value, 'User created.')) {
    create.value = { username: '', password: '', confirmPassword: '', role: 'auditor' };
  }
}
async function setRole(user, event) {
  const ok = await request(`/api/account/users/${encodeURIComponent(user.id)}/role`, 'PATCH', { role: event.target.value }, 'Permissions updated; affected sessions were signed out.');
  if (!ok) event.target.value = user.role;
}
async function resetUser() {
  const self = reset.value.id === currentUser.value?.id;
  if (await request(`/api/account/users/${encodeURIComponent(reset.value.id)}/password`, 'POST', { password: resetPassword.value, confirmPassword: resetConfirm.value }, 'Password reset; affected sessions were signed out.', !self)) {
    reset.value = null; resetPassword.value = ''; resetConfirm.value = '';
    if (self) { logout(); await router.replace('/login'); }
  }
}
async function markRead(notice) {
  await request(`/api/account/notifications/${notice.id}/read`, 'POST', {}, 'Notification marked as read.');
}
onMounted(load);
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-5">
    <header><h1 class="text-xl font-bold text-slate-900">User Management</h1><p class="mt-1 text-sm text-slate-600">Manage existing role presets. Purchasing and audit unlocking remain restricted to their existing account identities.</p></header>
    <p v-if="error" role="alert" class="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">{{ error }}</p>
    <p v-if="message" role="status" class="rounded-xl bg-teal-50 p-3 text-sm text-teal-800">{{ message }}</p>
    <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <h2 class="font-bold">Users</h2>
      <div class="mt-3 overflow-x-auto"><table class="w-full min-w-[600px] text-left text-sm">
        <thead class="text-xs uppercase text-slate-500"><tr><th class="p-2">Username</th><th class="p-2">Role</th><th class="p-2">Last credential change</th><th class="p-2">Action</th></tr></thead>
        <tbody><tr v-for="user in users" :key="user.id" class="border-t border-slate-100">
          <td class="p-2">{{ user.username }}<span v-if="user.id === 'user-bertha'" class="ml-1 text-xs text-teal-700">Developer</span><span v-if="['user-bertha','user-superadmin'].includes(user.id)" class="block text-xs text-slate-500">{{ user.role === 'admin' ? 'Purchasing blocked by Admin role' : 'Purchasing access' }}</span></td>
          <td class="p-2"><select :value="user.role" :disabled="busy || user.id === 'user-bertha'" class="rounded-lg border border-slate-300 p-2" @change="setRole(user, $event)"><option v-if="!roles.some(r => r.value === user.role)" :value="user.role">{{ user.role }}</option><option v-for="role in roles" :key="role.value" :value="role.value">{{ role.label }}</option></select></td>
          <td class="p-2">{{ user.credentialChangedAt ? new Date(user.credentialChangedAt).toLocaleString() : 'Not recorded' }}</td>
          <td class="p-2"><button type="button" class="font-bold text-teal-700" @click="reset = user; resetPassword = ''; resetConfirm = ''">Reset password</button></td>
        </tr></tbody>
      </table></div>
    </section>
    <form class="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" @submit.prevent="createUser">
      <h2 class="font-bold">Create user</h2>
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="text-sm font-medium">Username<input v-model="create.username" required maxlength="50" autocomplete="off" class="mt-1 w-full rounded-lg border border-slate-300 p-2" /></label>
        <label class="text-sm font-medium">Role<select v-model="create.role" class="mt-1 w-full rounded-lg border border-slate-300 p-2"><option v-for="role in roles" :key="role.value" :value="role.value">{{ role.label }}</option></select></label>
        <label class="text-sm font-medium">Password<input v-model="create.password" required minlength="12" maxlength="128" type="password" autocomplete="new-password" class="mt-1 w-full rounded-lg border border-slate-300 p-2" /></label>
        <label class="text-sm font-medium">Confirm password<input v-model="create.confirmPassword" required type="password" autocomplete="new-password" class="mt-1 w-full rounded-lg border border-slate-300 p-2" /></label>
      </div>
      <button :disabled="busy" class="rounded-lg bg-teal-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">Create user</button>
    </form>
    <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <h2 class="font-bold">Credential notifications <span class="text-sm text-teal-700">({{ unreadCount }} unread)</span></h2>
      <p v-if="!notifications.length" class="mt-3 text-sm text-slate-500">No notifications.</p>
      <ul class="mt-3 divide-y divide-slate-100"><li v-for="notice in notifications" :key="notice.id" class="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
        <span>{{ notice.changeType === 'username' ? `Username: ${notice.previousUsername} → ${notice.newUsername}` : `${notice.changeType === 'password_reset' ? 'Password reset' : 'Password changed'}: ${notice.newUsername}` }} · {{ new Date(notice.createdAt).toLocaleString() }} · {{ notice.readAt ? 'Read' : 'Unread' }}</span>
        <button v-if="!notice.readAt" type="button" :disabled="busy" class="font-bold text-teal-700" @click="markRead(notice)">Mark as read</button>
      </li></ul>
    </section>
    <div v-if="reset" class="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/50 p-4">
      <form class="w-full max-w-md space-y-3 rounded-2xl bg-white p-5 shadow-xl" role="dialog" aria-modal="true" aria-label="Reset user password" @submit.prevent="resetUser">
        <h2 class="font-bold">Reset password for {{ reset.username }}</h2>
        <p class="text-sm text-slate-600">All of this user's sessions will be signed out.</p>
        <label class="block text-sm font-medium">New password<input v-model="resetPassword" required minlength="12" maxlength="128" type="password" autocomplete="new-password" class="mt-1 w-full rounded-lg border border-slate-300 p-2" /></label>
        <label class="block text-sm font-medium">Confirm password<input v-model="resetConfirm" required type="password" autocomplete="new-password" class="mt-1 w-full rounded-lg border border-slate-300 p-2" /></label>
        <p v-if="error" role="alert" class="text-sm text-rose-700">{{ error }}</p>
        <div class="flex justify-end gap-3"><button type="button" @click="reset = null">Cancel</button><button :disabled="busy" class="rounded-lg bg-teal-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">Reset password</button></div>
      </form>
    </div>
  </div>
</template>
