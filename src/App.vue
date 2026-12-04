<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuth } from './composables/useAuth.js';
import { isSessionExpired, SESSION_MAX_AGE_MS } from './services/authFetch.js';
import { useToast } from './composables/useToast.js';
import { CalendarDays, ClipboardCheck, ClipboardList, ShoppingCart, TrendingUp, UploadCloud, Settings, Users } from 'lucide-vue-next';
import ToastHost from './components/ToastHost.vue';
import ChillerHeader from './components/ChillerHeader.vue';

const route = useRoute();
const router = useRouter();
const { currentUser, logout, canAccessStoreAudit, canAccessUploadAudits, canAccessStockAudit, canAccessCrewPage, canAccessAuditRecords, canAccessSalesReport, canAccessRestockPlanner } = useAuth();
const toast = useToast();
const sidebarOpen = ref(false);
const desktopNavigation = ref(false);
let desktopQuery;

function updateNavigationBreakpoint(event) {
  desktopNavigation.value = event.matches;
  sidebarOpen.value = event.matches && route.path !== '/login';
}

async function closeSidebar(restoreFocus = false) {
  sidebarOpen.value = false;
  if (restoreFocus) {
    await nextTick();
    document.getElementById('sidebar-toggle')?.focus();
  }
}

const pageNames = {
  '/store-audit': ['Audit', 'Store Audit', '2026'],
  '/store-audit2025': ['Audit', 'Store Audit', '2025'],
  '/upload-audits': ['Audit', 'Upload Audits'],
  '/stock-audit': ['Audit', 'Stock Audit'],
  '/stock-audit-crew': ['Audit', 'Stock Audit', 'Crew'],
  '/audit-records': ['Audit', 'Audit Records'],
  '/sales': ['Sales Report'],
  '/sales/esb-analytics': ['Sales Report', 'ESB Analytics'],
  '/purchasing': ['Purchasing'],
  '/account-settings': ['Account Settings'],
  '/user-management': ['User Management'],
};
const crumbs = computed(() => pageNames[route.path] || []);
const navItems = computed(() => [
  canAccessStoreAudit.value && { to: '/store-audit', label: 'Store Audit 2026', icon: CalendarDays, year: '26' },
  canAccessStoreAudit.value && { to: '/store-audit2025', label: 'Store Audit 2025', icon: CalendarDays, year: '25' },
  canAccessUploadAudits.value && { to: '/upload-audits', label: 'Upload Audits', icon: UploadCloud },
  canAccessStockAudit.value && { to: canAccessCrewPage.value && currentUser.value?.role === 'crew' ? '/stock-audit-crew' : '/stock-audit', label: 'Stock Audit', icon: ClipboardCheck },
  canAccessAuditRecords.value && { to: '/audit-records', label: 'Audit Records', icon: ClipboardList },
  canAccessSalesReport.value && { to: '/sales', label: 'Sales Report', icon: TrendingUp },
  canAccessRestockPlanner.value && { to: '/purchasing', label: 'Purchasing', icon: ShoppingCart },
  currentUser.value?.id === 'user-bertha' && { to: '/user-management', label: 'User Management', icon: Users },
  currentUser.value && { to: '/account-settings', label: 'Account Settings', icon: Settings },
].filter(Boolean));
watch(() => route.fullPath, (path, previous) => {
  if (path === '/login' || !desktopNavigation.value) sidebarOpen.value = false;
  else if (previous === '/login') sidebarOpen.value = true;
});

let warned = false;
function onKey(e) {
  if (e.key === 'Escape' && sidebarOpen.value &&
      (!desktopNavigation.value || document.getElementById('main-sidebar')?.contains(e.target) || e.target?.id === 'sidebar-toggle')) {
    closeSidebar(true);
    return;
  }
  const tag = (e.target?.tagName || '').toLowerCase();
  if (e.key !== '/' || ['input', 'textarea', 'select'].includes(tag) || e.target?.isContentEditable) return;
  const box = document.querySelector('input[type="search"], input[placeholder*="earch" i]');
  if (box) { e.preventDefault(); box.focus(); box.select?.(); }
}

// Force logout one hour after login
let expiryTimer = null;
function enforceExpiry() {
  const at = Number(sessionStorage.getItem('birmas_audit_login_at'));
  if (currentUser.value && at && !warned && Date.now() - at >= SESSION_MAX_AGE_MS - 60000) {
    warned = true;
    toast.error('You will be logged out in 1 minute. Finish and save your work.', 15000);
  }
  if (currentUser.value && isSessionExpired()) {
    logout();
    router.replace('/login');
  }
}
onMounted(() => {
  desktopQuery = window.matchMedia('(min-width: 1024px)');
  updateNavigationBreakpoint(desktopQuery);
  desktopQuery.addEventListener('change', updateNavigationBreakpoint);
  document.addEventListener('keydown', onKey);
  enforceExpiry();
  expiryTimer = setInterval(enforceExpiry, 5000);
});
onUnmounted(() => {
  clearInterval(expiryTimer);
  desktopQuery?.removeEventListener('change', updateNavigationBreakpoint);
  document.removeEventListener('keydown', onKey);
});
</script>

<template>
  <div class="min-h-screen bg-slate-100 text-slate-800 flex flex-col font-sans selection:bg-teal-500 selection:text-white">
    <!-- Header (shown on all pages except login) -->
    <ChillerHeader v-if="route.path !== '/login'" :sidebar-open="sidebarOpen" :desktop-navigation="desktopNavigation" @toggle-navigation="sidebarOpen = !sidebarOpen" />

    <div class="flex flex-1 min-w-0">
    <button v-if="sidebarOpen && route.path !== '/login'" type="button" class="fixed inset-0 z-50 bg-slate-950/50 lg:hidden" aria-label="Close navigation" @click="closeSidebar(true)"></button>
    <aside v-if="route.path !== '/login'" id="main-sidebar" class="fixed inset-y-0 left-0 z-50 w-64 max-w-[85vw] overflow-hidden border-r border-gray-300 bg-gray-100 text-gray-700 shadow-xl transition-[width,transform,visibility] duration-200 lg:sticky lg:top-16 lg:z-0 lg:h-[calc(100vh-4rem)] lg:max-w-none lg:shrink-0 lg:shadow-none" :class="sidebarOpen ? 'visible translate-x-0 lg:w-56' : 'invisible -translate-x-full lg:visible lg:w-[72px] lg:translate-x-0'" :inert="!sidebarOpen && !desktopNavigation" :aria-hidden="!sidebarOpen && !desktopNavigation">
      <div class="flex h-full flex-col overflow-y-auto px-2 py-4">
        <div v-if="sidebarOpen" class="mb-3 flex items-center justify-between px-3">
          <span class="text-xs font-bold uppercase tracking-wider text-gray-500">Navigation</span>
          <button type="button" class="rounded-md px-2 py-1 text-sm font-semibold hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-teal-600" :aria-label="desktopNavigation ? 'Collapse navigation' : 'Close navigation'" @click="closeSidebar(true)">{{ desktopNavigation ? 'Collapse' : 'Close' }}</button>
        </div>
        <nav class="space-y-1 border-t border-gray-300 pt-2" aria-label="Main navigation">
          <router-link v-for="n in navItems" :key="n.to" :to="n.to" class="flex min-h-12 items-center gap-3 rounded-lg px-3 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-teal-600" :class="[route.path === n.to || (n.to === '/sales' && route.path.startsWith('/sales/')) ? 'bg-gray-300 text-gray-900' : 'text-gray-700 hover:bg-gray-200 hover:text-gray-900', !sidebarOpen && desktopNavigation ? 'justify-center px-1' : '']" :aria-label="n.label" :title="!sidebarOpen && desktopNavigation ? n.label : undefined" :aria-current="route.path === n.to || (n.to === '/sales' && route.path.startsWith('/sales/')) ? 'page' : undefined" @click="!desktopNavigation && closeSidebar()">
            <span class="relative flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden="true"><component :is="n.icon" class="h-5 w-5" /><span v-if="n.year && !sidebarOpen && desktopNavigation" class="absolute -bottom-1 -right-2 rounded bg-gray-100 px-0.5 text-[9px] font-bold leading-none">{{ n.year }}</span></span>
            <span v-if="sidebarOpen || !desktopNavigation" class="min-w-0">{{ n.label }}</span>
          </router-link>
        </nav>
      </div>
    </aside>
    <div class="flex min-w-0 flex-1 flex-col">
    <nav v-if="crumbs.length && route.path !== '/login'" class="max-w-[1560px] w-full mx-auto px-4 sm:px-8 pt-3 text-xs text-slate-500 items-center gap-1.5 flex" aria-label="Breadcrumb">
      <template v-for="(c, i) in crumbs" :key="c">
        <span v-if="i" class="text-slate-300">/</span>
        <router-link v-if="route.path === '/sales/esb-analytics' && i === 0" to="/sales" class="hover:text-teal-700">{{ c }}</router-link>
        <span v-else :aria-current="i === crumbs.length - 1 ? 'page' : undefined" :class="i === crumbs.length - 1 ? 'font-bold text-slate-800' : ''">{{ c }}</span>
      </template>
    </nav>

    <!-- Routed View with generous left & right gutters -->
    <main
      class="flex-1 w-full"
      :class="route.path === '/login' ? '' : 'max-w-[1560px] mx-auto px-4 sm:px-8 py-5 sm:py-8'"
    >
      <router-view />
    </main>

    <!-- Footer -->
    <footer
      v-if="route.path !== '/login'"
      class="border-t border-slate-200 bg-white py-4 text-center text-xs text-slate-500"
    >
      <div class="max-w-[1560px] mx-auto px-4 sm:px-8 lg:px-12 xl:px-16 flex flex-col sm:flex-row items-center justify-between gap-2">
        <p>
          Birmas Store Stock Audit Station • Synchronized with ESB Inventory
        </p>
      </div>
    </footer>
    </div>
    </div>

    <ToastHost />
  </div>
</template>
