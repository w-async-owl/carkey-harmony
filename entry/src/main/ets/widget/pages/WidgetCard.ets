/**
 * 2×4 服务卡片（v58：紧凑化修复纵向裁切）。
 *
 * ★ 真机实测结论（2026-10-10 11:19~11:56 五轮截图）：
 *   1. message 动作不触发 onFormEvent → 按钮走 router + autoCmd（MainAbility 补执行）。
 *   2. 卡片内 Blank()/layoutWeight 撑开不可靠 → 图片定位用**内层 Stack alignContent Bottom**。
 *
 * ★ v58 真机实测（2026-10-30 10:42 截图）：
 *   - 卡片实际渲染高度仅 ~155vp（4 列 × 2 行规格），旧版内容总高 172vp →
 *     底部按钮行标签被裁一半。
 *   - 修复：全部行高压缩（24/56/16/40 → 22/46/14/34），边距收紧
 *     （padding 10→8、行间 margin 6→4/2），内容总高 172 → ~142vp，完整放下。
 *   - 车辆图同步缩小并上移（height 70→58，margin bottom 58→46）。
 *
 * ★ v56e 改版（用户需求）：
 *   - 车辆图换 app_icon 同款青色跑车（car_cyan.png，背景已抠除纯透明）。
 *   - 解锁/锁车/尾箱/空调 → 图标按钮（ic_unlock/ic_lock/ic_trunk/ic_ac，青色线稿+文字标签）。
 *   - 电量/续航/油量/里程只做样式美化（数值逻辑不动）。
 */
let storage = new LocalStorage();

@Entry(storage)
@Component
struct WidgetCard {
  @LocalStorageProp('modelText') modelText: string = '我的车辆';
  @LocalStorageProp('batteryText') batteryText: string = '--';
  @LocalStorageProp('batteryLevel') battLevel: number = -1;
  @LocalStorageProp('rangeText') rangeText: string = '-- km';
  @LocalStorageProp('odoText') odoText: string = '-- km';
  @LocalStorageProp('fuelText') fuelText: string = '--';
  @LocalStorageProp('lockText') lockText: string = '未知';
  @LocalStorageProp('lockOn') lockOn: number = 0;
  @LocalStorageProp('winText') winText: string = '未知';
  @LocalStorageProp('acText') acText: string = '未知';
  @LocalStorageProp('updateText') updateText: string = '--';
  /** v57e 蓝牙会话可用（DK 握手成功）。1=已标定指令走蓝牙，0=走云端。 */
  @LocalStorageProp('bleOk') bleOk: number = 0;

  /**
   * ★ v57 控车/刷新改 call 后台调用：不进 App 界面，后台执行后通知/卡片回填结果。
   *   （router 版作为失败降级保留在 git 历史；message 路径真机不生效，见文件头说明。）
   */
  private send(cmd: string): void {
    postCardAction(this, {
      'action': 'call',
      'abilityName': 'MainAbility',
      'params': { 'method': 'onCardCmd', 'message': cmd }
    });
  }

  /** v57：点车型名/电池信息区/车辆图进 App（按钮行是平级兄弟节点，点击不会冒泡到这些块）。 */
  private openApp(): void {
    postCardAction(this, {
      'action': 'router',
      'abilityName': 'MainAbility',
      'params': {}
    });
  }

  /** 电量分档色（百分比文字用，与预渲染图标色系一致）。 */
  private battColor(): string {
    if (this.battLevel > 50) { return '#22d3ee'; }
    if (this.battLevel > 20) { return '#e3b341'; }
    if (this.battLevel >= 0) { return '#f85149'; }
    return '#484f58';
  }

  /** 按电量选预渲染电池图（0~100 每 10% 一张，渐变填充+光晕，颜色分档）。 */
  private battRes(): Resource {
    if (this.battLevel > 90) { return $r('app.media.batt_100'); }
    if (this.battLevel > 80) { return $r('app.media.batt_090'); }
    if (this.battLevel > 70) { return $r('app.media.batt_080'); }
    if (this.battLevel > 60) { return $r('app.media.batt_070'); }
    if (this.battLevel > 50) { return $r('app.media.batt_060'); }
    if (this.battLevel > 40) { return $r('app.media.batt_050'); }
    if (this.battLevel > 30) { return $r('app.media.batt_040'); }
    if (this.battLevel > 20) { return $r('app.media.batt_030'); }
    if (this.battLevel > 10) { return $r('app.media.batt_020'); }
    if (this.battLevel >= 0) { return $r('app.media.batt_010'); }
    return $r('app.media.batt_000');
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      // ── 底层：青色跑车贴底贴右（透明背景，不遮内容）──
      Stack({ alignContent: Alignment.BottomEnd }) {
        Image($r('app.media.car_cyan'))
          .width('72%')
          .height(58)
          .objectFit(ImageFit.Contain)
          .opacity(0.32)
          .margin({ bottom: 46 })
      }
      .width('100%')
      .height('100%')
      .onClick(() => {
        this.openApp();
      })

      // ── 顶层：内容 ──
      Column() {
        // 顶栏：车型名 · 更新时间 · 刷新按钮（高 24）
        Row() {
          Text(this.modelText)
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor('#8b949e')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
            .onClick(() => {
              this.openApp();
            })
          Text(this.updateText)
            .fontSize(9)
            .fontColor('#484f58')
            .margin({ right: 6 })
          Text('↻')
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor('#22d3ee')
            .width(24)
            .height(24)
            .textAlign(TextAlign.Center)
            .borderRadius(12)
            .border({ width: 1.5, color: '#22d3ee' })
            .stateStyles({
              pressed: {
                .backgroundColor('#123544')
                .border({ width: 1.5, color: '#ffffff' })
              },
              normal: {
                .backgroundColor(Color.Transparent)
                .border({ width: 1.5, color: '#22d3ee' })
              }
            })
            .onClick(() => {
              this.send('refresh');
            })
        }
        .width('100%')
        .height(22)

        // 数据区：预渲染电池图标（渐变填充随电量变色）+ 百分比内嵌 + 右侧信息列（高 46）
        Row() {
          Stack({ alignContent: Alignment.Center }) {
            Image(this.battRes())
              .width(84)
              .height(44)
              .objectFit(ImageFit.Contain)
            // 百分比数字（电池内居中）
            Text(this.batteryText)
              .fontSize(11)
              .fontWeight(FontWeight.Bold)
              .fontColor('#f0f6fc')
              .letterSpacing(0.5)
              .margin({ left: 4, top: 3 })
          }
          .width(84)
          .height(44)

          Column({ space: 2 }) {
            // 续航：主信息行
            Row({ space: 5 }) {
              Text('续航')
                .fontSize(9)
                .fontColor('#0d1117')
                .backgroundColor('#22d3ee')
                .borderRadius(4)
                .padding({ left: 4, right: 4, top: 1, bottom: 1 })
              Text(this.rangeText)
                .fontSize(14)
                .fontWeight(FontWeight.Bold)
                .fontColor('#e6edf3')
            }
            .alignItems(VerticalAlign.Center)
            // 油 / 里程：次信息行
            Row({ space: 5 }) {
              Text('油量')
                .fontSize(9)
                .fontColor('#e3b341')
                .borderRadius(4)
                .border({ width: 1, color: '#57320a' })
                .padding({ left: 3, right: 3, top: 1, bottom: 1 })
              Text(this.fuelText)
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#e3b341')
            }
            .alignItems(VerticalAlign.Center)
            Row({ space: 5 }) {
              Text('里程')
                .fontSize(9)
                .fontColor('#8b949e')
                .borderRadius(4)
                .border({ width: 1, color: '#2d333b' })
                .padding({ left: 3, right: 3, top: 1, bottom: 1 })
              Text(this.odoText)
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#8b949e')
            }
            .alignItems(VerticalAlign.Center)
          }
          .alignItems(HorizontalAlign.Start)
          .margin({ left: 14 })
        }
        .width('100%')
        .height(46)
        .alignItems(VerticalAlign.Center)
        .margin({ top: 2 })
        .onClick(() => {
          this.openApp();
        })

        // 状态行（高 14）
        Row({ space: 12 }) {
          Text('● 门锁 ' + this.lockText)
            .fontSize(9)
            .fontColor(this.lockOn === 1 ? '#3fb950' : '#d29922')
          Text('● 车窗 ' + this.winText)
            .fontSize(9)
            .fontColor('#6e7681')
          Text('● 空调 ' + this.acText)
            .fontSize(9)
            .fontColor('#6e7681')
        }
        .width('100%')
        .height(14)
        .margin({ top: 4 })

        // 控车图标按钮行（高 34）
        Row({ space: 8 }) {
          this.cmdBtn('解锁', 'unlock', $r('app.media.ic_unlock'), '#3fb950')
          this.cmdBtn('锁车', 'lock', $r('app.media.ic_lock'), '#d29922')
          this.cmdBtn('尾箱', 'trunk', $r('app.media.ic_trunk'), '#e6edf3')
          this.cmdBtn('寻车', 'find', $r('app.media.ic_find'), '#e3b341')
        }
        .width('100%')
        .height(34)
        .margin({ top: 4 })
      }
      .width('100%')
      .height('100%')
      .padding(8)
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0d1117')
    // ★ v57：根节点不再挂 onClick —— 否则按钮点击会冒泡到根，整卡出现按压动画。
    //   进 App 入口 = 底层车辆图 Stack（车型名/电量/空白区点击都会落到它）。
  }

  /**
   * ★ v57f 通道角标：蓝牙直控=右上角小蓝牙图标；云端=不显示。
   *   蓝牙条件：蓝牙会话可用（DK 握手成功）且该指令 DK 已标定（解锁/锁车/尾箱）。
   */
  private willUseBle(cmd: string): boolean {
    const BLE_OK: string[] = ['unlock', 'lock', 'trunk', 'find'];
    return this.bleOk === 1 && BLE_OK.includes(cmd);
  }

  /**
   * 控车图标按钮：上图标下标签 + 右上角通道角标。
   * 图标为青色线稿（与车辆图同色系），标签色随动作语义（绿=解锁/黄=锁车…）。
   */
  @Builder
  cmdBtn(label: string, cmd: string, icon: Resource, ringColor: string) {
    Stack({ alignContent: Alignment.TopEnd }) {
      // 通道角标（右上角）：仅蓝牙直控时显示小蓝牙图标，云端不显示
      if (this.willUseBle(cmd)) {
        Image($r('app.media.ic_ble'))
          .width(10)
          .height(10)
          .objectFit(ImageFit.Contain)
          .margin({ top: 3, right: 4 })
      }
      Column({ space: 2 }) {
        Image(icon)
          .width(16)
          .height(16)
          .objectFit(ImageFit.Contain)
        Text(label)
          .fontSize(9)
          .fontWeight(FontWeight.Medium)
          .fontColor(ringColor)
      }
      .width('100%')
      .height('100%')
      .justifyContent(FlexAlign.Center)
    }
    .layoutWeight(1)
    .height(34)
    .borderRadius(10)
    // ★ v57c 按压反馈：卡片禁 onTouch/setTimeout（11706006），用框架级 stateStyles 按压态
    .backgroundColor('#141a22')
    .border({ width: 1, color: '#232b36' })
    .stateStyles({
      pressed: {
        .backgroundColor('#22303f')
        .border({ width: 1, color: ringColor })
      },
      normal: {
        .backgroundColor('#141a22')
        .border({ width: 1, color: '#232b36' })
      }
    })
    .onClick(() => {
      this.send(cmd);
    })
  }
}
