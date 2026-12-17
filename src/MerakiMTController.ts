import axios, { AxiosRequestConfig } from 'axios';
// eslint-disable-next-line import/no-extraneous-dependencies
import sdk, {
  Device,
  DeviceInformation,
  ScryptedDeviceBase,
  DeviceProvider,
  ScryptedDeviceType,
  Settings,
  Setting,
  ScryptedInterface,
  Refresh,
} from '@scrypted/sdk';
// eslint-disable-next-line import/no-unresolved, import/extensions
import MerakiMT from './MerakiMT';

const { deviceManager } = sdk;

// Minimum time between automatic API refreshes
const MIN_REFRESH_INTERVAL_MS = 30 * 1000;

export default class MerakiMTController extends ScryptedDeviceBase
  implements DeviceProvider, Settings, Refresh {
  devices = new Map<string, MerakiMT>();

  // MAC address of each discovered sensor, by serial number
  macs = new Map<string, string>();

  discovery: Promise<void> = Promise.resolve();

  discoveryTimer: ReturnType<typeof setTimeout>;

  pendingRefresh: Promise<void>;

  lastRefresh = 0;

  constructor() {
    super();
    this.queueDiscovery();
  }

  isConfigured(): boolean {
    return ['api_token', 'org_id', 'network_id'].every((key) => this.storage.getItem(key));
  }

  // Run discovery after any discovery already in progress
  queueDiscovery() {
    this.discovery = this.discovery
      .then(() => this.discoverDevices())
      .catch((e) => this.console.error('[Meraki MT Plugin] Discovery failed:', e.message));
  }

  // eslint-disable-next-line class-methods-use-this
  async getRefreshFrequency(): Promise<number> {
    return 60;
  }

  // Each request returns readings for every sensor, so concurrent refreshes share one request
  // and automatic refreshes are skipped if a request was made recently
  async refresh(refreshInterface: string, userInitiated: boolean): Promise<void> {
    if (!this.isConfigured()) return;

    if (!this.pendingRefresh) {
      if (!userInitiated && Date.now() - this.lastRefresh < MIN_REFRESH_INTERVAL_MS) return;

      this.lastRefresh = Date.now();
      this.pendingRefresh = this.updateReadings()
        .catch((e) => this.console.error('[Meraki MT Plugin] Refresh failed:', e.message))
        .finally(() => { this.pendingRefresh = undefined; });
    }
    await this.pendingRefresh;
  }

  async updateReadings(): Promise<void> {
    const url = `organizations/${this.storage.getItem('org_id')}/sensor/readings/latest?networkIds[]=${this.storage.getItem('network_id')}`;
    const resp = await this.req(url);

    resp.forEach((dev) => {
      const device = this.devices.get(dev.serial);

      // Ignore non-existant devices
      if (!device) return;

      // Iterate through each reading
      dev.readings.forEach((reading) => {
        device.console.log(`[${device.nativeId}] API:`, reading.metric, reading);

        switch (reading.metric) {
          case 'battery':
            device.batteryLevel = reading.battery.percentage;
            break;
          case 'temperature':
            device.temperature = reading.temperature.celsius;
            break;
          case 'humidity':
            device.humidity = reading.humidity.relativePercentage;
            break;
          case 'water':
            device.flooded = reading.water.present;
            break;
          case 'door':
            device.entryOpen = reading.door.open;
            break;
          case 'indoorAirQuality':
            device.setAirQualityFromIndex(reading.indoorAirQuality.score);
            break;
          case 'tvoc':
            device.vocDensity = reading.tvoc.concentration;
            break;
          case 'pm25':
            device.pm25Density = reading.pm25.concentration;
            break;
          case 'co2':
            device.co2ppm = reading.co2.concentration;
            break;
          default:
            break;
        }
      });
    });
  }

  async getSettings(): Promise<Setting[]> {
    return [
      {
        title: 'Meraki API Key',
        key: 'api_token',
        description: 'Meraki access token',
        type: 'password',
        value: this.storage.getItem('api_token'),
      },
      {
        title: 'Meraki Org ID',
        key: 'org_id',
        description: 'Meraki org ID',
        value: this.storage.getItem('org_id'),
      },
      {
        title: 'Meraki Network ID',
        key: 'network_id',
        description: 'Meraki network ID',
        value: this.storage.getItem('network_id'),
      },
      {
        title: 'MQTT Broker',
        key: 'mqtt_broker',
        description: 'MQTT Broker',
        value: this.storage.getItem('mqtt_broker') || 'mqtt://localhost:1883',
      },
    ];
  }

  async putSetting(key: string, value: string): Promise<void> {
    this.storage.setItem(key, value.toString());

    // Settings may be saved one at a time, so wait for changes to settle before applying them
    clearTimeout(this.discoveryTimer);
    this.discoveryTimer = setTimeout(() => {
      this.devices.forEach((device) => device.connectMqtt());
      this.queueDiscovery();
    }, 2000);
  }

  // Generic API request
  async req(
    endpoint: string,
  ): Promise<any> {
    // Configure API request
    const config: AxiosRequestConfig = {
      method: 'GET',
      baseURL: 'https://api.meraki.com/api/v1/',
      url: endpoint,
      headers: {
        'X-Cisco-Meraki-API-Key': this.storage.getItem('api_token'),
      },
      timeout: 10000,
    };

    return (await axios.request(config)).data;
  }

  async discoverDevices(): Promise<void> {
    if (!this.isConfigured()) {
      this.console.log('[Meraki MT Plugin] Enter the API key, org ID and network ID in Settings to discover sensors.');
      return;
    }

    // Get a list of devices
    const url = `organizations/${this.storage.getItem('org_id')}/devices?productTypes[]=sensor&networkIds[]=${this.storage.getItem('network_id')}`;
    const resp = await this.req(url);

    const devices: Device[] = [];
    const macs = new Map<string, string>();

    resp.forEach((dev) => {
      this.console.log(`[Meraki MT Plugin] Discovered ${dev.name} (${dev.model}) ${dev.mac} ${dev.sensor.metrics}`);

      const interfaces: ScryptedInterface[] = [];

      // Discover interfaces
      if (dev.sensor.metrics.includes('temperature')) interfaces.push(ScryptedInterface.Thermometer);
      if (dev.sensor.metrics.includes('humidity')) interfaces.push(ScryptedInterface.HumiditySensor);
      if (dev.sensor.metrics.includes('water')) interfaces.push(ScryptedInterface.FloodSensor);
      if (dev.sensor.metrics.includes('door')) interfaces.push(ScryptedInterface.EntrySensor);
      if (dev.sensor.metrics.includes('indoorAirQuality')) interfaces.push(ScryptedInterface.AirQualitySensor);
      if (dev.sensor.metrics.includes('pm25')) interfaces.push(ScryptedInterface.PM25Sensor);
      if (dev.sensor.metrics.includes('tvoc')) interfaces.push(ScryptedInterface.VOCSensor);
      if (dev.sensor.metrics.includes('co2')) interfaces.push(ScryptedInterface.CO2Sensor);

      // Do not create devices if no interfaces are supported
      if (interfaces.length === 0) {
        this.console.log(`[Meraki MT Plugin] ${dev.serial} No interfaces matched.`);
        return;
      }

      // All MT devices support Battery, and can be refreshed from the API
      interfaces.push(ScryptedInterface.Battery, ScryptedInterface.Refresh);

      const info: DeviceInformation = {
        model: dev.model,
        manufacturer: 'Cisco Meraki',
        serialNumber: dev.serial,
      };

      const device: Device = {
        nativeId: dev.serial,
        name: dev.name,
        type: ScryptedDeviceType.Sensor,
        info,
        interfaces,
      };

      devices.push(device);
      macs.set(dev.serial, dev.mac);
    });

    // Scrypted calls getDevice while syncing, so the MACs must be available first
    this.macs = macs;

    // Sync device list
    await deviceManager.onDevicesChanged({
      devices,
    });

    await Promise.all(devices.map((device) => this.getDevice(device.nativeId)));

    // Always fetch after discovery, so that new sensors get their first readings
    await this.refresh(undefined, true);
  }

  async getDevice(nativeId: string): Promise<any> {
    let device = this.devices.get(nativeId);
    if (!device && this.macs.has(nativeId)) {
      device = new MerakiMT(nativeId, this, this.macs.get(nativeId));
      this.devices.set(nativeId, device);
    }
    return device;
  }

  async releaseDevice(id: string, nativeId: string): Promise<void> {
    const device = this.devices.get(nativeId);
    this.devices.delete(nativeId);
    this.macs.delete(nativeId);
    await device?.mqtt.end(true);
  }
}
