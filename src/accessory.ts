import { PlatformAccessory, Service } from 'homebridge';
import { WindFreeRoomACPlatform } from './platform';
import { SmartThingsClient, SmartThingsApiError, DeviceStatus, fToC, cToF } from './smartthings';

// Index positions in the platformAccessories array (matches platform.ts order)
const IDX_THERMOSTAT = 0;
const IDX_WINDFREE   = 1;
const IDX_DRY        = 2;
const IDX_FAN        = 3;

// Polling pause after a quota error (HTTP 402/429) when SmartThings gives no Retry-After:
// starts at 5 minutes and doubles on each further quota error, up to 1 hour.
const QUOTA_BACKOFF_INITIAL_MS = 5 * 60_000;
const QUOTA_BACKOFF_MAX_MS = 60 * 60_000;
// A Retry-After from SmartThings is honored only within these bounds, so a 0 can't
// turn the pause off and a huge value can't stop polling indefinitely.
const RETRY_AFTER_MIN_MS = 60_000;

export class WindFreeRoomACAccessory {
  private thermostatService: Service;
  private windFreeService: Service;
  private dryService: Service;
  private fanService: Service;

  private cachedStatus: DeviceStatus | null = null;

  // Polling is paused until this time after a quota error
  private pollPausedUntil = 0;
  private nextBackoffMs = QUOTA_BACKOFF_INITIAL_MS;

  // Temperature range in Celsius (API reports 61-86F)
  private readonly MIN_TEMP_C = fToC(61);
  private readonly MAX_TEMP_C = fToC(86);

  constructor(
    private readonly platform: WindFreeRoomACPlatform,
    private readonly client: SmartThingsClient,
    accessories: PlatformAccessory[],
    pollIntervalSeconds: number,
  ) {
    const { Service, Characteristic } = this.platform;

    // ─── Thermostat
    const thermostatAcc = accessories[IDX_THERMOSTAT];
    thermostatAcc.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, 'WindFree Room AC')
      .setCharacteristic(Characteristic.SerialNumber, 'DA-AC-RAC-01001');

    this.thermostatService = thermostatAcc.getService(Service.Thermostat)
      ?? thermostatAcc.addService(Service.Thermostat);

    this.thermostatService.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.getCurrentHeatingCoolingState());

    this.thermostatService.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .onGet(() => this.getTargetHeatingCoolingState())
      .onSet(async (value) => this.setTargetHeatingCoolingState(value as number));

    this.thermostatService.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.getCurrentTemperature());

    this.thermostatService.getCharacteristic(Characteristic.TargetTemperature)
      .setProps({ minValue: this.MIN_TEMP_C, maxValue: this.MAX_TEMP_C, minStep: 0.5 })
      .onGet(() => this.getTargetTemperature())
      .onSet(async (value) => this.setTargetTemperature(value as number));

    this.thermostatService.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .setValue(Characteristic.TemperatureDisplayUnits.FAHRENHEIT);

    // ─── WindFree Switch
    const windFreeAcc = accessories[IDX_WINDFREE];
    windFreeAcc.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, 'WindFree AC - WindFree Mode');

    this.windFreeService = windFreeAcc.getService(Service.Switch)
      ?? windFreeAcc.addService(Service.Switch);

    this.windFreeService.getCharacteristic(Characteristic.On)
      .onGet(() => this.getWindFree())
      .onSet(async (value) => this.setWindFree(value as boolean));

    // ─── Dry Mode Switch
    const dryAcc = accessories[IDX_DRY];
    dryAcc.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, 'WindFree AC - Dry Mode');

    this.dryService = dryAcc.getService(Service.Switch)
      ?? dryAcc.addService(Service.Switch);

    this.dryService.getCharacteristic(Characteristic.On)
      .onGet(() => this.getDryMode())
      .onSet(async (value) => this.setDryMode(value as boolean));

    // ─── Fan Mode Switch
    const fanAcc = accessories[IDX_FAN];
    fanAcc.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, 'WindFree AC - Fan Mode');

    this.fanService = fanAcc.getService(Service.Switch)
      ?? fanAcc.addService(Service.Switch);

    this.fanService.getCharacteristic(Characteristic.On)
      .onGet(() => this.getFanMode())
      .onSet(async (value) => this.setFanMode(value as boolean));

    // ─── Start polling
    this.poll();
    setInterval(() => this.poll(), pollIntervalSeconds * 1000).unref();
  }

  // ─── Polling

  // force: poll even while paused, used right after a command succeeded. The pause itself
  // is only cleared once a status call succeeds.
  private async poll(force = false): Promise<void> {
    if (!force && Date.now() < this.pollPausedUntil) {
      return;
    }
    try {
      this.cachedStatus = await this.client.getDeviceStatus();
      this.resumePolling();
      this.pushUpdates();
    } catch (err) {
      this.platform.log.error('Failed to poll device status:', err instanceof Error ? err.message : String(err));
      this.pauseOnQuotaError(err);
    }
  }

  // Stop polling for a while when SmartThings says the account is over its API quota,
  // since every further request while blocked can keep the block in place.
  private pauseOnQuotaError(err: unknown): void {
    if (!(err instanceof SmartThingsApiError) || !err.isQuotaError) {
      return;
    }
    const pauseMs = err.retryAfterMs !== undefined
      ? Math.min(Math.max(err.retryAfterMs, RETRY_AFTER_MIN_MS), QUOTA_BACKOFF_MAX_MS)
      : this.nextBackoffMs;
    if (err.retryAfterMs === undefined) {
      this.nextBackoffMs = Math.min(this.nextBackoffMs * 2, QUOTA_BACKOFF_MAX_MS);
    }
    this.pollPausedUntil = Date.now() + pauseMs;
    const minutes = Math.round(pauseMs / 60_000);
    if (err.status === 402) {
      this.platform.log.warn(
        `SmartThings refused API access (HTTP 402) — pausing status polling for ${minutes} min. ` +
        'The SmartThings API requires a paid Developer Plan: subscribe in the SmartThings Developer Workspace, ' +
        'or, if you already have one, the monthly API quota is used up; consider raising pollInterval.',
      );
    } else {
      this.platform.log.warn(
        `SmartThings rate limit hit (HTTP 429) — pausing status polling for ${minutes} min. ` +
        'Consider raising pollInterval in the plugin config.',
      );
    }
  }

  private resumePolling(): void {
    if (this.pollPausedUntil) {
      this.platform.log.info('SmartThings API reachable again — resuming status polling');
    }
    this.pollPausedUntil = 0;
    this.nextBackoffMs = QUOTA_BACKOFF_INITIAL_MS;
  }

  private pushUpdates(): void {
    if (!this.cachedStatus) {
      return;
    }
    const { Characteristic } = this.platform;

    this.thermostatService.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      this.getCurrentHeatingCoolingState(),
    );
    this.thermostatService.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      this.getTargetHeatingCoolingState(),
    );
    this.thermostatService.updateCharacteristic(
      Characteristic.CurrentTemperature,
      this.getCurrentTemperature(),
    );
    this.thermostatService.updateCharacteristic(
      Characteristic.TargetTemperature,
      this.getTargetTemperature(),
    );
    this.windFreeService.updateCharacteristic(Characteristic.On, this.getWindFree());
    this.dryService.updateCharacteristic(Characteristic.On, this.getDryMode());
    this.fanService.updateCharacteristic(Characteristic.On, this.getFanMode());
  }

  // ─── Getters (read from cache)

  private getCurrentHeatingCoolingState(): number {
    const { Characteristic } = this.platform;
    if (!this.cachedStatus || this.cachedStatus.switch === 'off') {
      return Characteristic.CurrentHeatingCoolingState.OFF;
    }
    switch (this.cachedStatus.airConditionerMode) {
      case 'heat': return Characteristic.CurrentHeatingCoolingState.HEAT;
      case 'cool':
      case 'dry':
      case 'wind': return Characteristic.CurrentHeatingCoolingState.COOL;
      case 'auto':
      default:     return Characteristic.CurrentHeatingCoolingState.COOL; // best fit for auto
    }
  }

  private getTargetHeatingCoolingState(): number {
    const { Characteristic } = this.platform;
    if (!this.cachedStatus || this.cachedStatus.switch === 'off') {
      return Characteristic.TargetHeatingCoolingState.OFF;
    }
    switch (this.cachedStatus.airConditionerMode) {
      case 'heat': return Characteristic.TargetHeatingCoolingState.HEAT;
      case 'cool': return Characteristic.TargetHeatingCoolingState.COOL;
      case 'auto': return Characteristic.TargetHeatingCoolingState.AUTO;
      case 'dry':
      case 'wind': return Characteristic.TargetHeatingCoolingState.COOL;
      default:     return Characteristic.TargetHeatingCoolingState.AUTO;
    }
  }

  private getCurrentTemperature(): number {
    return fToC(this.cachedStatus?.temperature ?? 72);
  }

  private getTargetTemperature(): number {
    const raw = fToC(this.cachedStatus?.coolingSetpoint ?? 75);
    return Math.min(Math.max(raw, this.MIN_TEMP_C), this.MAX_TEMP_C);
  }

  private getWindFree(): boolean {
    return this.cachedStatus?.acOptionalMode === 'windFree';
  }

  private getDryMode(): boolean {
    return this.cachedStatus?.switch === 'on' && this.cachedStatus?.airConditionerMode === 'dry';
  }

  private getFanMode(): boolean {
    return this.cachedStatus?.switch === 'on' && this.cachedStatus?.airConditionerMode === 'wind';
  }

  // ─── Setters (send command then refresh cache)

  private async setTargetHeatingCoolingState(value: number): Promise<void> {
    const { Characteristic } = this.platform;
    this.platform.log.info('Setting thermostat mode to', value);
    try {
      if (value === Characteristic.TargetHeatingCoolingState.OFF) {
        await this.client.setPower(false);
      } else {
        await this.client.setPower(true);
        const mode = {
          [Characteristic.TargetHeatingCoolingState.HEAT]: 'heat',
          [Characteristic.TargetHeatingCoolingState.COOL]: 'cool',
          [Characteristic.TargetHeatingCoolingState.AUTO]: 'auto',
        }[value] ?? 'auto';
        await this.client.setAirConditionerMode(mode);
      }
      await this.poll(true);
    } catch (err) {
      this.platform.log.error('Failed to set thermostat mode:', err instanceof Error ? err.message : String(err));
      this.pauseOnQuotaError(err);
      throw err;
    }
  }

  private async setTargetTemperature(valueC: number): Promise<void> {
    const tempF = Math.round(cToF(valueC));
    this.platform.log.info('Setting target temperature to', tempF, 'F');
    try {
      await this.client.setCoolingSetpoint(tempF);
      await this.poll(true);
    } catch (err) {
      this.platform.log.error('Failed to set target temperature:', err instanceof Error ? err.message : String(err));
      this.pauseOnQuotaError(err);
      throw err;
    }
  }

  private async setWindFree(on: boolean): Promise<void> {
    this.platform.log.info('Setting WindFree to', on);
    try {
      await this.client.setOptionalMode(on ? 'windFree' : 'off');
      await this.poll(true);
    } catch (err) {
      this.platform.log.error('Failed to set WindFree mode:', err instanceof Error ? err.message : String(err));
      this.pauseOnQuotaError(err);
      throw err;
    }
  }

  private async setExclusiveMode(on: boolean, mode: string, displayName: string): Promise<void> {
    this.platform.log.info(`Setting ${displayName} to`, on);
    try {
      if (on) {
        await this.client.setPower(true);
        await this.client.setAirConditionerMode(mode);
      } else if (this.cachedStatus?.airConditionerMode === mode) {
        // Only leave this mode if it's the active one; otherwise turning the switch off is a no-op
        await this.client.setAirConditionerMode('auto');
      }
      await this.poll(true);
    } catch (err) {
      this.platform.log.error(`Failed to set ${displayName}:`, err instanceof Error ? err.message : String(err));
      this.pauseOnQuotaError(err);
      throw err;
    }
  }

  private async setDryMode(on: boolean): Promise<void> {
    return this.setExclusiveMode(on, 'dry', 'Dry mode');
  }

  private async setFanMode(on: boolean): Promise<void> {
    return this.setExclusiveMode(on, 'wind', 'Fan mode');
  }
}
