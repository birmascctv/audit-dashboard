<script setup>
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '../composables/useAuth.js';
import { authFetchJson } from '../services/authFetch.js';

const { currentUser, logout } = useAuth();
const router = useRouter();
const username = ref('');
const usernamePassword = ref('');
const currentPassword = ref('');
const password = ref('');
const confirmPassword = ref('');
const saving = ref(false);
const error = ref('');

async function submit(type) {
  error.value = '';
  saving.value = true;
  try {
    await authFetchJson('/api/account/credentials', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(type === 'username'
        ? { type, username: username.value, currentPassword: usernamePassword.value }
        : { type, currentPassword: currentPassword.value, password: password.value, confirmPassword: confirmPassword.value }),
    });
    logout();
    await router.replace('/login');
  } catch (err) {
    error.value = err.message;
  } finally { saving.value = false; }
}
</script>

<template>
  <div class="mx-auto max-w-3xl space-y-5">
    <header><h1 class="text-xl font-bold text-slate-900">Account Settings</h1><p class="mt-1 text-sm text-slate-600">Signed in as {{ currentUser?.username }}. Changes require you to sign in again.</p></header>
    <p v-if="error" role="alert" class="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">{{ error }}</p>
    <form class="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" @submit.prevent="submit('username')">
      <h2 class="font-bold">Change username</h2>
      <label class="block text-sm font-medium">New username<input v-model="username" required maxlength="50" autocomplete="username" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" /></label>
      <label class="block text-sm font-medium">Current password<input v-model="usernamePassword" required type="password" autocomplete="current-password" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" /></label>
      <button :disabled="saving" class="rounded-lg bg-teal-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">Save username</button>
    </form>
    <form class="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" @submit.prevent="submit('password')">
      <h2 class="font-bold">Change password</h2>
      <label class="block text-sm font-medium">Current password<input v-model="currentPassword" required type="password" autocomplete="current-password" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" /></label>
      <label class="block text-sm font-medium">New password<input v-model="password" required minlength="12" maxlength="128" type="password" autocomplete="new-password" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" /></label>
      <label class="block text-sm font-medium">Confirm new password<input v-model="confirmPassword" required type="password" autocomplete="new-password" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" /></label>
      <p class="text-xs text-slate-500">Use 12–128 characters, without leading or trailing spaces.</p>
      <button :disabled="saving" class="rounded-lg bg-teal-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">Save password</button>
    </form>
  </div>
</template>
