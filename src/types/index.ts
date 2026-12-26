export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** assistant 的深度思考过程（仅开启深度思考且模型支持时才有） */
  reasoning?: string;
  /** 分流带入的前文记忆：不在界面显示，但会作为上下文发给模型 */
  hidden?: boolean;
  timestamp: Date;
}

export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  createdAt: Date;
  updatedAt: Date;
  /** 是否置顶（置顶的会话排在侧栏最上方） */
  pinned?: boolean;
  /** 该会话当前使用的模型（切换模型时同步更新） */
  model?: string;
}

export interface ModelPrice {
  /** 输入价格（美元 / 百万 token） */
  input: number;
  /** 输出价格（美元 / 百万 token） */
  output: number;
  /** 附加说明，如「闲时半价」 */
  note?: string;
}

export interface Model {
  id: string;
  name: string;
  description: string;
  /** 是否支持返回推理过程（深度思考） */
  reasoning?: boolean;
  /** 官方 API 标准价，用于在下拉框中展示 */
  price?: ModelPrice | null;
}

export interface User {
  id: string;
  phone: string;
  isAdmin: boolean;
  createdAt?: string;
  /** 昵称，空字符串表示未设置 */
  displayName?: string;
  /** 头像（data URL），空字符串表示用默认头像 */
  avatar?: string;
}
