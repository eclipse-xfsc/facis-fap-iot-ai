<!-- SPDX-License-Identifier: Apache-2.0 -->
<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import Button from 'primevue/button'
import PageHeader from '@/components/common/PageHeader.vue'
import DataTablePage from '@/components/common/DataTablePage.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import { auth, getAccessToken } from '@/auth'
import { toColumnDefs, describeFilter, errorMessage, noTokenMessage, networkErrorMessage, type FilteredDataResponse } from '@/services/filteredData'

// CR Flow D / TC-GOV-001: profile-filtered preview of a lakehouse table. The
// rows/columns are decided by OPA from the verified token claims (date window
// + role row filter, per-role column allow-list): the UI only displays what
// the policy returned. Local dev: POST /demo/data on the mock (:8080, proxied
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
    // fetch itself failed: vite proxy could not reach the mock on :8080
    error.value = networkErrorMessage()
  } finally {
    loading.value = false
  }
}

onMounted(load)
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
      <Button label="Reload" icon="pi-refresh" size="small" :loading="loading" @click="load" />
    </div>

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
</style>
