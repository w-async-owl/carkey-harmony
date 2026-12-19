/**
 * 广播报文解析（AD Structures）。
 *
 * 为什么需要它：鸿蒙 `ble.ScanResult` 只给原始 `data: ArrayBuffer`，
 * 不像 Android 的 ScanResult 那样直接提供 serviceUuids / manufacturerData。
 * 要判断「这是不是一台 BYD 车机」，只能自己按 BLE 广播格式拆。
 *
 * AD Structure 格式： [len][type][payload...]，len 含 type 字节。
 * 相关 type：
 *   0x02/0x03  16-bit Service UUID（不完整/完整）
 *   0x04/0x05  32-bit Service UUID
 *   0x06/0x07  128-bit Service UUID
 *   0xFF       Manufacturer Specific Data（前 2 字节小端 = 厂商 ID）
 */
export class AdvParser {
  static parseServiceUuids(data: ArrayBuffer): string[] {
    const out: string[] = [];
    if (!data || data.byteLength === 0) {
      return out;
    }
    const b = new Uint8Array(data);
    let i = 0;
    while (i + 1 < b.length) {
      const len = b[i];
      if (len === 0) {
        break;
      }
      const type = b[i + 1];
      const start = i + 2;
      let end = start + len - 1;
      if (end > b.length) {
        end = b.length;
      }
      if (type === 0x02 || type === 0x03) {
        for (let p = start; p + 1 < end; p += 2) {
          out.push(AdvParser.uuid16(b[p] | (b[p + 1] << 8)));
        }
      } else if (type === 0x04 || type === 0x05) {
        for (let p = start; p + 3 < end; p += 4) {
          const v = (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
          out.push(AdvParser.uuid32(v));
        }
      } else if (type === 0x06 || type === 0x07) {
        for (let p = start; p + 15 < end; p += 16) {
          out.push(AdvParser.uuid128(b.subarray(p, p + 16)));
        }
      }
      i += len + 1;
    }
    return out;
  }

  static parseManufacturerIds(data: ArrayBuffer): number[] {
    const out: number[] = [];
    if (!data || data.byteLength === 0) {
      return out;
    }
    const b = new Uint8Array(data);
    let i = 0;
    while (i + 1 < b.length) {
      const len = b[i];
      if (len === 0) {
        break;
      }
      const type = b[i + 1];
      const start = i + 2;
      if (type === 0xff && start + 1 < b.length) {
        out.push(b[start] | (b[start + 1] << 8));
      }
      i += len + 1;
    }
    return out;
  }

  /**
   * 取广播里的设备名（AD type 0x08 短名 / 0x09 完整名）。
   * 鸿蒙 ScanResult 没有 deviceName 字段，只能从这里取。
   */
  static parseLocalName(data: ArrayBuffer): string {
    if (!data || data.byteLength === 0) {
      return '';
    }
    const b = new Uint8Array(data);
    let i = 0;
    while (i + 1 < b.length) {
      const len = b[i];
      if (len === 0) {
        break;
      }
      const type = b[i + 1];
      const start = i + 2;
      let end = start + len - 1;
      if (end > b.length) {
        end = b.length;
      }
      if (type === 0x08 || type === 0x09) {
        let s = '';
        for (let p = start; p < end; p++) {
          s += String.fromCharCode(b[p]);
        }
        return s;
      }
      i += len + 1;
    }
    return '';
  }

  /** 16-bit UUID → 蓝牙基础 UUID 展开。 */
  private static uuid16(v: number): string {
    return '0000' + AdvParser.hex(v, 4) + '-0000-1000-8000-00805f9b34fb';
  }

  /** 32-bit UUID → 蓝牙基础 UUID 展开。 */
  private static uuid32(v: number): string {
    return AdvParser.hex(v, 8) + '-0000-1000-8000-00805f9b34fb';
  }

  /** 128-bit：广播里是小端，需反序后再按 8-4-4-4-12 分组。 */
  private static uuid128(raw: Uint8Array): string {
    const r = new Uint8Array(16);
    for (let k = 0; k < 16; k++) {
      r[k] = raw[15 - k];
    }
    const s = AdvParser.hexBytes(r);
    return s.substring(0, 8) + '-' + s.substring(8, 12) + '-' + s.substring(12, 16) + '-' +
      s.substring(16, 20) + '-' + s.substring(20, 32);
  }

  private static hexBytes(b: Uint8Array): string {
    let s = '';
    for (let k = 0; k < b.length; k++) {
      const h = b[k].toString(16);
      s += (h.length === 1 ? '0' + h : h);
    }
    return s.toLowerCase();
  }

  private static hex(v: number, width: number): string {
    let s = (v >>> 0).toString(16);
    while (s.length < width) {
      s = '0' + s;
    }
    return s.toLowerCase();
  }
}
