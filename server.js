const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { createServer } = require('http');
const { Server } = require('socket.io');

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// 中间件
app.use(cors());
app.use(express.json());

// MongoDB连接 - 使用MongoDB Atlas免费版
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb+srv://23558335_db_user:l1272351821Q@cluster0.6xvehqd.mongodb.net/shijian_ai?retryWrites=true&w=majority';

mongoose.connect(MONGODB_URI)
  .then(() => console.log('MongoDB连接成功'))
  .catch(err => console.error('MongoDB连接失败:', err));

// 用户模型
const UserSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  deviceId: { type: String, required: true, unique: true },
  expireDate: { type: Date, default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) }, // 默认7天试用
  isActive: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', UserSchema);

// 信号记录模型
const SignalSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  type: { type: String, enum: ['buy', 'sell'], required: true },
  message: { type: String },
  timestamp: { type: Date, default: Date.now },
  executed: { type: Boolean, default: false }
});

const Signal = mongoose.model('Signal', SignalSchema);

// JWT密钥
const JWT_SECRET = process.env.JWT_SECRET || 'shijian_ai_secret_key_2024';

// 认证中间件
const authMiddleware = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: '未提供token' });
    
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (error) {
    res.status(401).json({ error: 'token无效' });
  }
};

// ========== API路由 ==========

// 用户注册
app.post('/api/register', async (req, res) => {
  try {
    const { username, password, deviceId } = req.body;
    
    // 检查用户是否存在
    const existingUser = await User.findOne({ $or: [{ username }, { deviceId }] });
    if (existingUser) {
      return res.status(400).json({ error: '用户已存在或设备已注册' });
    }
    
    // 加密密码
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // 创建用户
    const user = new User({
      username,
      password: hashedPassword,
      deviceId,
      expireDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) // 7天试用期
    });
    
    await user.save();
    
    res.json({ 
      success: true, 
      message: '注册成功',
      deviceId,
      expireDate: user.expireDate
    });
  } catch (error) {
    console.error('注册错误:', error);
    res.status(500).json({ error: '注册失败' });
  }
});

// 用户登录
app.post('/api/login', async (req, res) => {
  try {
    const { username, password, deviceId } = req.body;
    
    const user = await User.findOne({ username });
    if (!user) return res.status(400).json({ error: '用户不存在' });
    
    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) return res.status(400).json({ error: '密码错误' });
    
    // 更新设备ID
    if (deviceId && deviceId !== user.deviceId) {
      user.deviceId = deviceId;
      await user.save();
    }
    
    // 检查是否过期
    const isExpired = new Date() > user.expireDate;
    
    const token = jwt.sign(
      { userId: user._id, username: user.username },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    
    res.json({
      success: true,
      token,
      username: user.username,
      deviceId: user.deviceId,
      expireDate: user.expireDate,
      isExpired
    });
  } catch (error) {
    console.error('登录错误:', error);
    res.status(500).json({ error: '登录失败' });
  }
});

// 获取用户信息
app.get('/api/user', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: '用户不存在' });
    
    const isExpired = new Date() > user.expireDate;
    
    res.json({
      username: user.username,
      deviceId: user.deviceId,
      expireDate: user.expireDate,
      isExpired,
      isActive: user.isActive
    });
  } catch (error) {
    res.status(500).json({ error: '获取用户信息失败' });
  }
});

// Webhook接收信号（TradingView推送）
app.post('/api/webhook/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const { message, type } = req.body;
    
    // 查找用户
    const user = await User.findById(userId);
    if (!user || !user.isActive) {
      return res.status(404).json({ error: '用户不存在或未激活' });
    }
    
    // 检查是否过期
    if (new Date() > user.expireDate) {
      return res.status(403).json({ error: '会员已过期' });
    }
    
    // 判断信号类型
    let signalType = type;
    if (!signalType && message) {
      if (message.includes('多') || message.includes('buy') || message.includes('上涨')) {
        signalType = 'buy';
      } else if (message.includes('空') || message.includes('sell') || message.includes('下跌')) {
        signalType = 'sell';
      }
    }
    
    if (!signalType) {
      return res.status(400).json({ error: '无法识别信号类型' });
    }
    
    // 保存信号
    const signal = new Signal({
      userId: user._id,
      type: signalType,
      message: message || (signalType === 'buy' ? '做多信号' : '做空信号')
    });
    await signal.save();
    
    // 通过WebSocket推送给APP
    io.to(userId).emit('signal', {
      type: signalType,
      message: signal.message,
      timestamp: signal.timestamp
    });
    
    res.json({ success: true, signalId: signal._id });
  } catch (error) {
    console.error('Webhook错误:', error);
    res.status(500).json({ error: '处理信号失败' });
  }
});

// 获取信号历史
app.get('/api/signals', authMiddleware, async (req, res) => {
  try {
    const signals = await Signal.find({ userId: req.user.userId })
      .sort({ timestamp: -1 })
      .limit(50);
    
    res.json(signals);
  } catch (error) {
    res.status(500).json({ error: '获取信号失败' });
  }
});

// ========== 后台管理API ==========

// 获取所有用户（后台管理）
app.get('/api/admin/users', async (req, res) => {
  try {
    const users = await User.find().select('-password').sort({ createdAt: -1 });
    res.json(users);
  } catch (error) {
    res.status(500).json({ error: '获取用户列表失败' });
  }
});

// 延长会员时间（后台管理）
app.post('/api/admin/extend', async (req, res) => {
  try {
    const { deviceId, days } = req.body;
    
    const user = await User.findOne({ deviceId });
    if (!user) return res.status(404).json({ error: '用户不存在' });
    
    // 延长到期时间
    const currentExpire = user.expireDate > new Date() ? user.expireDate : new Date();
    user.expireDate = new Date(currentExpire.getTime() + days * 24 * 60 * 60 * 1000);
    await user.save();
    
    res.json({
      success: true,
      username: user.username,
      deviceId: user.deviceId,
      newExpireDate: user.expireDate
    });
  } catch (error) {
    res.status(500).json({ error: '延长会员失败' });
  }
});

// ========== WebSocket ==========

io.on('connection', (socket) => {
  console.log('客户端连接:', socket.id);
  
  // 加入用户房间
  socket.on('join', (userId) => {
    socket.join(userId);
    console.log(`用户 ${userId} 加入房间`);
  });
  
  socket.on('disconnect', () => {
    console.log('客户端断开:', socket.id);
  });
});

// 健康检查
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

// 启动服务器
const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`服务器运行在端口 ${PORT}`);
});