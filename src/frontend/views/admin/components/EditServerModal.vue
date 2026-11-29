<template>
  <AdminDialog :open="show" :title="currentServerName" size="edit" :busy="saving" @close="$emit('close')">
    <template #body><div class="admin-node-edit-form"><input type="hidden" v-model="editForm.id"><div class="form-row">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.hostnameLabel }} <span class="required">*</span></label>
          <input type="text" name="edit_name" autocomplete="off" v-model="editForm.name" class="form-input" placeholder="e.g. My Server">
        </div>

        <div class="form-group flex-1">
          <label for="edit-server-group" class="form-label">{{ trans.groupName }}</label>
          <GroupNameInput id="edit-server-group" input-name="edit_server_group" v-model="editForm.server_group" :servers="servers" :trans="trans" :disabled="saving" />
        </div>
      </div>
<div class="form-row">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.tags }}</label>
          <input type="text" name="edit_tags" autocomplete="off" v-model="editForm.tags" class="form-input" :placeholder="trans.tagsPlaceholder">
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.region }} CN/US/GB</label>
          <input type="text" name="edit_region" autocomplete="off" v-model.trim="editForm.region" class="form-input" :placeholder="trans.regionPlaceholder">
        </div>
      </div>
<div class="form-group">
        <label class="form-label">{{ trans.note }}</label>
        <textarea name="edit_note" autocomplete="off" v-model="editForm.note" class="form-textarea" rows="2" :placeholder="trans.notePlaceholder"></textarea>
      </div><div class="form-row admin-node-options">
        <div class="form-group flex-1">
          <label class="checkbox-item no-margin">
            <input type="checkbox" v-model="editForm.auto_renewal">
            <span>
              <b>{{ trans.autoRenewal }}</b>
            </span>
          </label>
        </div>

        <div class="form-group">
          <label class="checkbox-item no-margin">
            <input type="checkbox" :checked="editForm.auto_update" @change="handleAutoUpdateChange">
            <span>
              <b>{{ trans.autoUpdate }}</b>
            </span>
          </label>
        </div>

        <div class="form-group">
          <label class="checkbox-item no-margin">
            <input type="checkbox" v-model="editForm.is_hidden">
            <span>
              <b>{{ trans.hideFromPublic }}</b>
            </span>
          </label>
        </div>

        <div v-if="hasNodeNotificationOptions" class="form-group">
          <label class="checkbox-item no-margin">
            <input type="checkbox" v-model="editForm.offline_notify_disabled">
            <span>
              <b>{{ trans.disableOfflineNotify }}</b>
            </span>
          </label>
        </div>
      </div><section class="admin-form-section"><h4>{{ trans.traffic }}</h4><div class="admin-responsive-fields">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.trafficLimit }} (GB)</label>
          <input type="number" name="edit_traffic_limit" autocomplete="off" v-model="editForm.traffic_limit" class="form-input" placeholder="e.g. 1000" min="0" step="1">
        </div>
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.trafficCalcType }}</label>
          <select v-model="editForm.traffic_calc_type" class="form-select">
            <option value="total">{{ trans.trafficCalcTotal }}</option>
            <option value="ul">{{ trans.trafficCalcUl }}</option>
            <option value="dl">{{ trans.trafficCalcDl }}</option>
            <option value="max">{{ trans.trafficCalcMax }}</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.trafficResetDay }}
            <HelpTooltip :text="trans.trafficResetDayTip" />
          </label>
          <select ref="editResetDayRef" name="edit_reset_day" v-model="editForm.reset_day" class="form-select">
            <option :value="0">0</option>
            <option v-for="day in 31" :key="day" :value="day">{{ day }}</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.trafficAlertPercent }} (%)
            <HelpTooltip :text="trans.trafficAlertPercentTip" />
          </label>
          <input type="number" name="edit_traffic_alert_percent" autocomplete="off" v-model="editForm.traffic_alert_percent" class="form-input" min="0" max="100" step="1">
        </div>
      </div></section><details class="admin-details"><summary>{{ trans.billing }}</summary><div class="admin-responsive-fields">
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.currency }}</label>
          <select v-model="editForm.currency" class="form-select">
            <option v-for="item in currencySelectOptions" :key="item.symbol" :value="item.symbol">{{ currencyLabel(item) }}</option>
          </select>
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.price }}</label>
          <input type="text" name="edit_price" autocomplete="off" inputmode="decimal" v-model="editForm.price" class="form-input" placeholder="40.00" @blur="normalizePriceInput">
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.billingCycle }}</label>
          <select v-model="editForm.billing_cycle" class="form-select">
            <option v-for="item in billingCycleOptions" :key="item.value" :value="item.value">{{ cycleLabel(item) }}</option>
          </select>
        </div>

        <div class="form-group flex-1">
          <label class="form-label">{{ trans.expirationDate }}</label>
          <input type="date" name="edit_expire_date" autocomplete="off" v-model="editForm.expire_date" class="form-input" @click="openDatePicker">
        </div>
      </div></details><details class="admin-details"><summary>{{ trans.agentVersion }}</summary><p class="text-muted text-sm">{{ agentVersion || '-' }}</p><div class="admin-responsive-fields">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.collectInterval }}
            <HelpTooltip :text="trans.collectIntervalHint" />
          </label>
          <select v-model="editForm.collect_interval" class="form-select">
            <option :value="0">0</option>
            <option :value="1">1</option>
            <option :value="2">2</option>
            <option :value="5">5</option>
            <option :value="10">10</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">{{ trans.reportInterval }}</label>
          <select v-model="editForm.report_interval" class="form-select">
            <option :value="30">30</option>
            <option :value="60">60</option>
            <option :value="120">120</option>
            <option :value="180">180</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.connectionMode }}
            <HelpTooltip v-if="!isWssReportEnabled" :text="trans.wssReportDisabledConnectionHint" />
          </label>
          <select v-model="editForm.connection_mode" class="form-select" :disabled="!isWssReportEnabled">
            <option value="auto">{{ trans.connectionModeAuto }}</option>
            <option value="http">{{ trans.connectionModeHttp }}</option>
          </select>
        </div>
        <div v-if="isWssReportEnabled && editForm.connection_mode === 'auto'" class="form-group flex-1">
          <label class="form-label">{{ trans.wssReportInterval }}</label>
          <select v-model="editForm.wss_report_interval" class="form-select">
            <option v-for="second in 5" :key="second" :value="second">{{ second }}</option>
          </select>
        </div>
      </div>
<div class="admin-responsive-fields">
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.pingMode }}
            <HelpTooltip :text="trans.pingModeIcmpRootHint" />
          </label>
          <select v-model="editForm.ping_mode" class="form-select">
            <option value="tcp">TCP</option>
            <option value="icmp">ICMP (root)</option>
          </select>
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.networkInterface }}
            <HelpTooltip :text="trans.networkInterfaceHint" />
          </label>
          <input type="text" name="edit_interface" autocomplete="off" v-model.trim="editForm.interface" class="form-input" placeholder="eth0">
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.rxCorrection }} (GB)
            <HelpTooltip :text="trans.correctionHint" />
          </label>
          <input type="text" inputmode="decimal" name="edit_rx_correction" autocomplete="off" v-model="editForm.rx_correction" :disabled="saving" class="form-input" placeholder="0">
        </div>
        <div class="form-group flex-1">
          <label class="form-label">
            {{ trans.txCorrection }} (GB)
            <HelpTooltip :text="trans.correctionHint" />
          </label>
          <input type="text" inputmode="decimal" name="edit_tx_correction" autocomplete="off" v-model="editForm.tx_correction" :disabled="saving" class="form-input" placeholder="0">
        </div>
      </div>
      <p v-if="editForm.traffic_correction?.status" class="server-secondary" role="status">{{ trans['correction_' + editForm.traffic_correction.status] }}</p>
      <div v-if="editForm.traffic_correction" class="admin-form-actions"><button type="button" class="btn" :disabled="saving" @click="$emit('refresh-correction')">{{ trans.refresh }}</button><button v-if="['queued','prepared','unsupported'].includes(editForm.traffic_correction.status)" type="button" class="btn" :disabled="saving" @click="$emit('cancel-correction')">{{ trans.cancel }}</button></div>
<p class="server-secondary">{{ trans.latencyNodeHint }}</p><div class="admin-form-actions"><a class="btn admin-quiet" :href="`/#/server/${encodeURIComponent(editForm.id)}?apiIndex=${selectedApiIndex}`">{{ trans.view }}</a><button type="button" class="btn" @click="$emit('terminal-access')">{{ trans.terminalAccess }}</button></div></details><p v-if="error" class="text-red" role="alert">{{ error }}</p></div></template>
    <template #footer>
      <button @click="$emit('close')" class="btn" :disabled="saving">{{ trans.cancel }}</button>
      <button @click="$emit('save')" class="btn btn-primary" :disabled="saving">{{ saving ? trans.saving : trans.save }}</button>
    </template>
  </AdminDialog>
</template>

<script setup>
import AdminDialog from './AdminDialog.vue'
import GroupNameInput from './GroupNameInput.vue'
import { computed, watch } from 'vue'
import HelpTooltip from './AdminHelp.vue'

import { currentLang } from '../../../utils/i18n.js'
import { BILLING_CYCLES, CURRENCY_OPTIONS, getLocalizedOptionField, normalizePrice, renewExpireDateIfNeeded } from '../../../utils/server.js'

const editForm = defineModel('editForm', { type: Object, required: true })

const props = defineProps({
  trans: { type: Object, required: true },
  show: { type: Boolean, default: false },
  saving: { type: Boolean, default: false },
  currentServerName: { type: String, default: '' },
  agentVersion: String, error: String, selectedApiIndex: { type: Number, default: 0 },
  settings: { type: Object, required: true },
  servers: { type: Array, default: () => [] }
})

const billingCycleOptions = BILLING_CYCLES
const currencyOptions = CURRENCY_OPTIONS
const currencySelectOptions = computed(() => {
  const currentCurrency = String(editForm.value.currency || '').trim()
  if (!currentCurrency || currencyOptions.some(item => item.symbol === currentCurrency)) {
    return currencyOptions
  }
  return [
    { symbol: currentCurrency, nameZh: currentCurrency, nameEn: currentCurrency },
    ...currencyOptions
  ]
})

const cycleLabel = (item) => getLocalizedOptionField(item, 'label', currentLang.value)
const currencyLabel = (item) => `${item.symbol} ${getLocalizedOptionField(item, 'name', currentLang.value)}`

const normalizeTgNotifySetting = (value) => {
  if (value === true || value === 'true') return '5'
  if (value === false || value === 'false' || value === undefined || value === null || value === '') return '0'

  const minutes = Number(value)
  if (Number.isInteger(minutes) && (minutes === 0 || (minutes >= 2 && minutes <= 30))) {
    return String(minutes)
  }

  return '0'
}

const isOfflineNotifyEnabled = computed(() => normalizeTgNotifySetting(props.settings.tg_notify) !== '0')
const hasNodeNotificationOptions = computed(() => (
  !!props.settings.tg_bot_token &&
  isOfflineNotifyEnabled.value
))
const isWssReportEnabled = computed(() => props.settings.wss_report_enabled === true)

const normalizePriceInput = () => {
  editForm.value.price = normalizePrice(editForm.value.price)
}

const openDatePicker = (event) => {
  const input = event?.currentTarget
  if (typeof input?.showPicker !== 'function') return
  try {
    input.showPicker()
  } catch (_) {}
}

watch(
  () => [editForm.value.auto_renewal, editForm.value.billing_cycle, editForm.value.expire_date],
  () => {
    if (!editForm.value.auto_renewal) return
    const renewal = renewExpireDateIfNeeded(
      editForm.value.expire_date,
      editForm.value.billing_cycle,
      editForm.value.auto_renewal
    )
    if (renewal.renewed) {
      editForm.value.expire_date = renewal.expire_date
    }
  }
)

watch(
  isWssReportEnabled,
  (enabled) => {
    if (!enabled) {
      editForm.value.connection_mode = 'http'
    }
  },
  { immediate: true }
)

const emit = defineEmits(['save', 'close', 'toggle-auto-update', 'terminal-access'])

const handleAutoUpdateChange = (event) => {
  const nextValue = event.target.checked
  if (nextValue) {
    event.target.checked = false
  }
  emit('toggle-auto-update', nextValue)
}
</script>
