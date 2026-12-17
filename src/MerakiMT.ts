// eslint-disable-next-line import/no-extraneous-dependencies
import {
  ScryptedDeviceBase,
  Thermometer,
  HumiditySensor,
  TemperatureUnit,
  Battery,
  FloodSensor,
  EntrySensor,
  AirQualitySensor,
  PM25Sensor,
  VOCSensor,
  AirQuality,
  CO2Sensor,
  Refresh,
} from '@scrypted/sdk';
import { AsyncMqttClient } from 'async-mqtt';
// eslint-disable-next-line import/no-unresolved, import/extensions
import MerakiMTController from './MerakiMTController';

const MQTT = require('async-mqtt');

export default class MerakiMT extends ScryptedDeviceBase
  implements Refresh, Battery, HumiditySensor, Thermometer, FloodSensor, EntrySensor,
  AirQualitySensor, PM25Sensor, VOCSensor, CO2Sensor {
  device: any;

  provider: MerakiMTController;

  mac: string;

  mqtt: AsyncMqttClient;

  constructor(nativeId: string, provider: MerakiMTController, mac: string) {
    super(nativeId);
    this.provider = provider;
    this.mac = mac;

    this.connectMqtt();
  }

  // Connect to the configured broker, replacing any existing connection
  connectMqtt() {
    this.mqtt?.end(true);

    const mqtt: AsyncMqttClient = MQTT.connect(this.provider.storage.getItem('mqtt_broker') || 'mqtt://localhost:1883', {
      clientId: `merakimt/${this.nativeId}`,
    });
    this.mqtt = mqtt;

    mqtt.on('error', (e) => this.console.error(`[${this.nativeId}] MQTT error:`, e.message));

    mqtt.on('message', (topic, message) => {
      try {
        this.handleMessage(topic, message);
      } catch (e) {
        this.console.error(`[${this.nativeId}] MQTT: ignoring invalid message on ${topic}:`, e.message);
      }
    });

    mqtt.on('connect', async () => {
      this.console.log(`[${this.nativeId}] MQTT started`);
      try {
        await mqtt.subscribe(`meraki/v1/mt/${this.provider.storage.getItem('network_id')}/ble/${this.mac.toUpperCase()}/+`);
      } catch (e) {
        this.console.error(`[${this.nativeId}] MQTT subscribe failed:`, e.message);
      }
    });
  }

  handleMessage(topic: string, message: Buffer) {
    const metric = topic.split('/')[6];
    const json = JSON.parse(message.toString());
    this.console.log(`[${this.nativeId}] MQTT:`, metric, json);

    switch (metric) {
      case 'door':
        this.entryOpen = json.open;
        break;
      case 'batteryPercentage':
        this.batteryLevel = json.batteryPercentage;
        break;
      case 'waterDetection':
        this.flooded = json.wet;
        break;
      case 'temperature':
        this.temperature = json.celsius;
        break;
      case 'humidity':
        this.humidity = json.humidity;
        break;
      case 'iaqIndex':
        this.setAirQualityFromIndex(json.iaqIndex);
        break;
      default:
        break;
    }
  }

  async getRefreshFrequency(): Promise<number> {
    return this.provider.getRefreshFrequency();
  }

  async refresh(refreshInterface: string, userInitiated: boolean): Promise<void> {
    return this.provider.refresh(refreshInterface, userInitiated);
  }

  setTemperatureUnit(temperatureUnit: TemperatureUnit): Promise<void> {
    throw new Error(`[${this.nativeId}]: setTemperatureUnit ${temperatureUnit}. Not implemented.`);
  }

  setAirQualityFromIndex(iaqIndex: number) {
    // Scrypted and HomeKit rank Poor as worse than Inferior
    if (typeof iaqIndex !== 'number') this.airQuality = AirQuality.Unknown;
    else if (iaqIndex > 92) this.airQuality = AirQuality.Excellent;
    else if (iaqIndex > 79) this.airQuality = AirQuality.Good;
    else if (iaqIndex > 59) this.airQuality = AirQuality.Fair;
    else if (iaqIndex > 39) this.airQuality = AirQuality.Inferior;
    else this.airQuality = AirQuality.Poor;
  }
}
