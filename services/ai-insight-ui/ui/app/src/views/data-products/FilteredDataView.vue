<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import Button from 'primevue/button'
import PageHeader from '@/components/common/PageHeader.vue'
import DataTablePage from '@/components/common/DataTablePage.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import { auth, getAccessToken } from '@/auth'
import { decodeJwt } from '@/oidc'
import { toColumnDefs, describeFilter, errorMessage, noTokenMessage, networkErrorMessage, type FilteredDataResponse } from '@/services/filteredData'

// CR Flow D / TC-GOV-001: profile-filtered preview of a lakehouse table. The
// rows/columns are decided by OPA from the verified token claims (date window
// + role row filter, per-role column allow-list): the UI only displays what
// the policy returned. Local dev: POST /demo/data on the mock (:8090, proxied
// by vite); in cluster: the APISIX /lakehouse/data/<assetId> route.
const ASSET_ID = 'dataset:facis:net-grid-hourly'
// human label of the asset (metadata.title in services/dsp-connector/orce/config/datasets.json)
const ASSET_LABEL = 'Net Grid Hourly KPIs'

const loading = ref(false)
const error = ref<string | null>(null)
const result = ref<FilteredDataResponse | null>(null)

const columnDefs = computed(() => toColumnDefs(result.value?.columns ?? []))
const rows = computed<Record<string, unknown>[]>(() => result.value?.rows ?? [])
const filterInfo = computed(() => result.value
  ? `${describeFilter(result.value.predicate, result.value.columns)}: ${result.value.assetId} (${result.value.layer}.${result.value.table}), ${result.value.rowCount} rows`
  : '')

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  result.value = null
  const token = getAccessToken()
  if (!token) {
    error.value = noTokenMessage(auth.isAuthenticated)
    loading.value = false
    return
  }
  try {
    const r = await fetch('/demo/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ assetId: ASSET_ID })
    })
    const body = await r.json().catch(() => null)
    if (!r.ok) {
      error.value = errorMessage(r.status, body)
      return
    }
    result.value = body as FilteredDataResponse
  } catch {
    // fetch itself failed: vite proxy could not reach the mock on :8090
    error.value = networkErrorMessage()
  } finally {
    loading.value = false
  }
}

// ── Via DSP contract ────────────────────────────────────────────────────────
// Same asset, but read THROUGH a DSP contract: the mock runs
// facis.contract/enforce with the verified token claims, so the rows/columns
// are exactly the contract's date window + visible columns. Revoking the
// contract (here or on the demo panel :8091) turns this into HTTP 403.
type Contract = Record<string, any>
const tab = ref<'profile' | 'contract'>('profile')
const contracts = ref<Record<string, Contract>>({})
const selectedCt = ref<string>('')
const ctLoading = ref(false)
const ctError = ref<string | null>(null)
const ctResult = ref<{ decision: any; contract: Contract | null; columns: string[]; rowCount: number; rows: Record<string, unknown>[] } | null>(null)
const myOrg = computed(() => {
  const t = getAccessToken()
  if (!t) return ''
  const claims = decodeJwt(t) as Record<string, unknown>
  return typeof claims.org_did === 'string' ? claims.org_did : ''
})
const myContracts = computed(() => {
  const org = myOrg.value
  const all = contracts.value
  const entries = Object.entries(all).filter(([, c]) => !org || c.assignee === org)
  return entries.map(([k, c]) => ({ id: k, ...c }))
})
const ctColumnDefs = computed(() => toColumnDefs(ctResult.value?.columns ?? []))
const ctRows = computed<Record<string, unknown>[]>(() => ctResult.value?.rows ?? [])
const ctInfo = computed(() => {
  const r = ctResult.value
  return r ? `${describeFilter(r.decision?.predicate || '', r.columns)} via contract, ${r.rowCount} rows` : ''
})
function describeContract(c: Contract & { id: string }): string {
  const win = c.date_from && c.date_to ? `from ${c.date_from} to ${c.date_to}`
    : c.date_from ? `from ${c.date_from} (open-ended)` : 'with no date bound'
  const cols = Array.isArray(c.columns) && c.columns.length ? c.columns.join(', ') : 'all columns'
  return `${c.id}: ${c.assigner || 'provider'} grants ${c.assignee || '?'} role ${Array.isArray(c.roles) ? c.roles.join(', ') : c.roles} on ${c.dataset || ASSET_ID}, ${win}, columns: ${cols}.`
}
async function authHeaders(): Promise<HeadersInit> {
  const token = getAccessToken()
  return { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }
}
async function loadContracts(): Promise<void> {
  const token = getAccessToken()
  if (!token) return
  try {
    const r = await fetch('/demo/contracts', { headers: await authHeaders() })
    if (!r.ok) return
    const body = await r.json().catch(() => null)
    contracts.value = body?.contracts ?? {}
    const mine = myContracts.value
    if (!mine.some((c) => c.id === selectedCt.value)) selectedCt.value = mine.length ? mine[mine.length - 1].id : ''
  } catch { /* keep the previous list */ }
}
async function loadContractData(): Promise<void> {
  ctLoading.value = true
  ctError.value = null
  ctResult.value = null
  const token = getAccessToken()
  if (!token) { ctError.value = noTokenMessage(auth.isAuthenticated); ctLoading.value = false; return }
  if (!selectedCt.value) { ctError.value = 'No active contract for your organisation: create one on the demo panel (http://localhost:8091/).'; ctLoading.value = false; return }
  try {
    const r = await fetch('/demo/contract-data', {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ assetId: ASSET_ID, contractType: selectedCt.value })
    })
    const body = await r.json().catch(() => null)
    if (!r.ok) { ctError.value = errorMessage(r.status, body); return }
    ctResult.value = body
  } catch {
    ctError.value = networkErrorMessage()
  } finally {
    ctLoading.value = false
  }
}
async function revokeContract(): Promise<void> {
  if (!selectedCt.value) return
  ctLoading.value = true
  ctError.value = null
  try {
    const r = await fetch('/demo/contract', {
      method: 'DELETE',
      headers: await authHeaders(),
      body: JSON.stringify({ contractType: selectedCt.value })
    })
    const body = await r.json().catch(() => null)
    if (!r.ok) { ctError.value = errorMessage(r.status, body); return }
    ctResult.value = null
    await loadContracts()
    // after revocation, prove the access is gone: the next load must be denied
    await loadContractData()
  } catch {
    ctError.value = networkErrorMessage()
  } finally {
    ctLoading.value = false
  }
}

onMounted(() => { load(); loadContracts() })
</script>

<template>
  <div>
    <PageHeader
      :title="`My Data: ${ASSET_LABEL}`"
      subtitle="Only the rows and columns your profile may see, per the negotiated ODRL contract (date window + role), enforced by the policy engine"
      :breadcrumbs="[{ label: 'Data Products', to: '/data-products/all' }, { label: 'My Data' }]"
    />

    <div class="filtered-toolbar">
      <span class="filtered-toolbar__profile">profile: <b>{{ auth.user?.role ?? 'not logged in' }}</b></span>
      <Button :label="'By profile'" size="small" :outlined="tab !== 'profile'" @click="tab = 'profile'; load()" />
      <Button :label="'Via DSP contract'" size="small" :outlined="tab !== 'contract'" @click="tab = 'contract'; loadContracts()" />
      <Button label="Reload" icon="pi-refresh" size="small" :loading="loading" @click="tab === 'profile' ? load() : loadContractData()" />
    </div>

    <template v-if="tab === 'profile'">
      <p v-if="filterInfo" class="filtered-info">{{ filterInfo }}</p>
      <p v-if="error" class="filtered-error">{{ error }}</p>

      <DataTablePage
        v-if="result"
        title=""
        :columns="columnDefs"
        :data="rows"
        :loading="loading"
        :rows-per-page="10"
        :search-fields="result.columns"
        empty-icon="pi-filter"
        empty-title="No rows"
        empty-message="The policy filter returned no rows for your profile."
      />
      <EmptyState
        v-else-if="!error"
        icon="pi-filter"
        title="Nothing loaded yet"
        message="The filtered preview loads automatically when you are logged in."
      />
    </template>

    <template v-else>
      <div class="contract-picker">
        <div v-if="myContracts.length === 0" class="filtered-info">
          No active DSP contract for your organisation ({{ myOrg || 'unknown org' }}).
          Create one on the demo panel at http://localhost:8091/.
        </div>
        <div v-for="c in myContracts" :key="c.id" class="contract-item">
          <label class="contract-item__label">
            <input type="radio" name="ct" :value="c.id" v-model="selectedCt" />
            <span class="contract-item__desc">{{ describeContract(c) }}</span>
          </label>
        </div>
      </div>
      <div class="filtered-toolbar">
        <Button label="Load data via contract" size="small" :loading="ctLoading" :disabled="!selectedCt" @click="loadContractData" />
        <Button label="Revoke contract" size="small" severity="danger" :loading="ctLoading" :disabled="!selectedCt" @click="revokeContract" />
      </div>
      <p v-if="ctInfo" class="filtered-info">{{ ctInfo }}</p>
      <p v-if="ctError" class="filtered-error">{{ ctError }}</p>

      <DataTablePage
        v-if="ctResult"
        title=""
        :columns="ctColumnDefs"
        :data="ctRows"
        :loading="ctLoading"
        :rows-per-page="10"
        :search-fields="ctResult.columns"
        empty-icon="pi-file"
        empty-title="No rows"
        empty-message="The contract's date window matched no rows."
      />
      <EmptyState
        v-else-if="!ctError"
        icon="pi-file"
        title="Nothing loaded yet"
        message="Select a contract and load the data you may see through it."
      />
    </template>
  </div>
</template>

<style scoped>
.filtered-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 8px 0;
}
.filtered-info {
  font-family: monospace;
  font-size: 12px;
  background: var(--surface-ground, #161b22);
  border: 1px solid var(--surface-border, #30363d);
  border-radius: 6px;
  padding: 6px 10px;
}
.filtered-error {
  color: #f85149;
}
.contract-picker {
  margin: 8px 0;
}
.contract-item {
  font-size: 12.5px;
  padding: 8px 0;
  border-bottom: 1px solid var(--surface-border, #30363d);
}
.contract-item:last-child {
  border-bottom: none;
}
.contract-item__label {
  display: flex;
  gap: 8px;
  align-items: baseline;
  cursor: pointer;
}
.contract-item__desc {
  font-family: monospace;
  line-height: 1.5;
}
</style>
