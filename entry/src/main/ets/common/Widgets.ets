import { Theme, ThemeTokens } from './Theme';

/**
 * 通用输入框。
 *
 * ★ 存在的唯一理由：ArkUI 的 placeholder 默认色是半透明浅灰，叠在本 App 的深色底上
 *   （#161b22）几乎看不清，必须显式指定 placeholderColor。以前每个页面各写一遍样式，
 *   漏一个就"看不见提示字"，现在统一收在这里，改一处全站生效。
 */
@Component
export struct AppTextField {
  @Prop placeholder: string = '';
  @Prop text: string = '';
  @Prop password: boolean = false;
  @Prop maxLen: number = 64;
  onChange: (v: string) => void = (v: string): void => {
    // 默认空实现：未传 onChange 时也不报错
  };

  build() {
    TextInput({ placeholder: this.placeholder, text: this.text })
      .width('100%')
      .height(Theme.INPUT_H)
      .fontSize(15)
      .fontColor(Theme.TEXT)
      .placeholderColor(Theme.PLACEHOLDER)
      .placeholderFont({ size: 14 })
      .caretColor(Theme.ACCENT)
      .backgroundColor(Theme.CARD)
      .border({ width: 1, color: Theme.BORDER })
      .borderRadius(Theme.RADIUS)
      .padding({ left: 12, right: 12 })
      .maxLength(this.maxLen)
      .type(this.password ? InputType.Password : InputType.Normal)
      .onChange((v: string) => {
        this.onChange(v);
      })
      .margin({ bottom: 10 })
  }
}

/**
 * 通用滑条行（标签 + 右侧实时数值 + 滑条）。
 *
 * ★ 为什么必须封装成独立 @Component，且用「@Prop + onChange 回调」而不是 @Builder：
 *   1) @Builder 的普通参数是**值拷贝**。写成
 *        @Builder slider(label: string, value: number, ...) {
 *          Text(`${value}`); Slider({ value }).onChange(v => value = v)
 *        }
 *      拖动时 onChange 改的只是那个局部副本，父级 @State 写了但 Builder 里的
 *      `value` 变量不会回读，表现为「滑条能拖、右侧数字不动」——
 *      本项目在这个坑上反复了三次（传值 → 回调 → $state 引用都不行）。
 *   2) @Link 在这里也不行：SliderRow 是 Tab 内容里首次构建的，
 *      父级 @State 尚未完成首次同步时@Link 读到 undefined，
 *      Math.round(undefined) = NaN，界面直接显示「NaN」，滑块位置也全乱。
 *
 *   @Prop（父→子单向同步）+ onChange（子→父回写）就是 ArkUI 官方受控组件写法：
 *   父 @State 变 → @Prop 推下来 → 数值文本与滑块位置同帧更新；
 *   用户拖动 → onChange 回调 → 父 @State 变 → 回到第一步，闭环。
 *
 * 用法（父级必须声明为 @State）：
 *   SliderRow({
 *     label: '进入阈值', unit: ' dBm',
 *     value: this.enter, min: -100, max: -30, step: 1,
 *     onChange: (v: number) => { this.enter = v; },
 *   })
 */
@Component
export struct SliderRow {
  @Prop label: string = '';
  /** 数值后缀，如 ' dBm' / ' 秒' / '' */
  @Prop unit: string = '';
  @Prop value: number = 0;
  @Prop min: number = 0;
  @Prop max: number = 100;
  @Prop step: number = 1;
  onChange: (v: number) => void = (v: number): void => {
    // 默认空实现：未传 onChange 时拖动不崩
  };

  @State th: ThemeTokens = Theme.t();
  private unsubTheme: (() => void) | null = null;

  aboutToAppear(): void {
    this.th = Theme.t();
    this.unsubTheme = Theme.subscribe((t: ThemeTokens) => {
      this.th = t;
    });
  }

  aboutToDisappear(): void {
    if (this.unsubTheme !== null) {
      this.unsubTheme();
      this.unsubTheme = null;
    }
  }

  build() {
    Column() {
      Row() {
        Text(this.label)
          .fontColor(this.th.TEXT)
          .fontSize(14)
        Blank()
        Text(`${this.text()}${this.unit}`)
          .fontColor(this.th.ACCENT)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
      }
      .width('100%')

      Slider({
        value: this.value,
        min: this.min,
        max: this.max,
        step: this.step,
        style: SliderStyle.OutSet,
      })
        .width('100%')
        .selectedColor(this.th.ACCENT)
        .blockColor(this.th.ACCENT)
        .trackColor(this.th.BTN)
        // step=1 时不画步进点，否则会挤成一排密集小圆点
        .showSteps(this.step > 1)
        .onChange((v: number) => {
          this.onChange(v);
        })
    }
    .width('100%')
    .margin({ top: 6 })
  }

  /** 防NaN：@Prop 首帧可能是 undefined/NaN，统一兜成 0 再取整。 */
  private text(): string {
    const v: number = this.value;
    if (v === undefined || v === null || Number.isNaN(v)) {
      return '0';
    }
    return String(Math.round(v));
  }
}

/**
 * 次级说明文字（灰色 12 号，用于字段下方的补充说明）。
 */
@Component
export struct HintText {
  @Prop text: string = '';
  @Prop top: number = 0;

  build() {
    Text(this.text)
      .fontColor(Theme.TEXT_DIM)
      .fontSize(Theme.FONT_HINT)
      .width('100%')
      .margin({ top: this.top, bottom: 6 })
  }
}

/**
 * 车况详情的一行「键 — 值」。
 *
 * ★ 同样必须用 @Component + @Prop，不能用 @Builder：
 *   @Builder 的普通参数是**值拷贝**，父级 @State 更新后 Builder 里的
 *   `v` 不会重新求值 —— 表现为「日志里车况早就正常了（门锁=1 已锁），
 *   界面却一直停在 '--'」。车况面板十几行全是这个坑的受害者，
 *   与SliderRow 是同一个根因，本项目已因此反复踩坑，这里一次改对。
 */
@Component
export struct KvRow {
  @Prop k: string = '';
  @Prop v: string = '';

  build() {
    Row() {
      Text(this.k)
        .fontSize(14)
        .fontColor(Theme.TEXT_DIM)
      Blank()
      Text(this.v)
        .fontSize(14)
        .fontColor(Theme.TEXT)
        .fontWeight(FontWeight.Medium)
    }
    .width('100%')
    .height(32)
  }
}

/**
 * 状态胶囊（车辆页 Hero 卡右上角四枚，对标安卓 .pill）。
 * ★ 2026-10-09 v18：必须 @Component + @Prop —— 此前是 VehiclePage 内的 @Builder
 *   值传参，首帧渲染后永不刷新（ArkUI 值传参语义），车况到了四胶囊仍冻结在
 *   首帧「离线 + 灰 --」。项目里 SliderRow/KvRow 因同款问题早已改 @Component，
 *   这次补上最后一只。
 */
@Component
export struct PillDot {
  @Prop text: string = '';
  @Prop dotColor: string = '#8093AC';

  build() {
    Row({ space: 5 }) {
      Circle({ width: 7, height: 7 })
        .fill(this.dotColor)
      Text(this.text)
        .fontSize(10)
        .fontWeight(FontWeight.Medium)
        .fontColor('#EEF0F4')
    }
    .backgroundColor('rgba(255,255,255,0.12)')
    .border({ width: 1, color: 'rgba(255,255,255,0.18)' })
    .borderRadius(18)
    .padding({ left: 9, right: 9, top: 3, bottom: 3 })
  }
}
