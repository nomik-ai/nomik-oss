# Terminal Testing Guide

## 🚀 Quick Test

1. Open browser to: http://localhost:3106/
2. Terminal should load with prompt visible
3. Type commands and press Enter - they should execute
4. Test these keyboard shortcuts:
   - **Ctrl+Shift+C**: Copy selected text
   - **Ctrl+Shift+V**: Paste from clipboard
   - **Ctrl+L**: Clear terminal screen
   - **Ctrl+Plus**: Zoom in
   - **Ctrl+Minus**: Zoom out
   - **Ctrl+0**: Reset zoom
   - **Ctrl+Shift+F**: Search in terminal

## 📐 Viewport Testing

1. Resize browser window - terminal should resize automatically
2. Terminal should fill 100% of its container
3. No scrollbars should appear in the container
4. Terminal content should be properly visible

## ⚡ Performance Testing

1. Run `ls -la /` - should be instant
2. Run `cat /etc/passwd` - output should stream smoothly
3. Run `top` or `htop` - should update in real-time
4. Colors should be vibrant (256 color support)

## 🔧 Advanced Features

### WebGL Acceleration
- Check console for "✅ WebGL acceleration enabled"
- Terminal rendering should be smooth

### Unicode Support
- Test emojis: `echo "🚀 🎯 ✅"`
- Test special characters: `echo "™ © ® ± ≈ ≤ ≥"`

### Links
- Type a URL like `https://google.com`
- Ctrl+Click should open in new tab

## 🐛 Common Issues & Solutions

### Terminal Not Showing
- Check browser console for errors
- Ensure WebSocket is connected (check Network tab)
- Verify sandbox service is running on port 3104

### No Keyboard Input
- Click on terminal to focus
- Check if WebSocket status is "connected"

### Resize Issues
- Refresh the page
- Check if ResizeObserver errors in console

## 📊 Expected Console Output

When working correctly, you should see:
```
🚀 Initializing state-of-the-art terminal v2 for session: [sessionId]
✅ WebGL acceleration enabled
📐 Terminal fitted to [cols]x[rows]
✅ State-of-the-art terminal v2 initialized for session [sessionId]
🔌 Terminal WebSocket connected: [sessionId]
✅ Connected to session: [sessionId]
```

## 🎯 Success Criteria

✅ Terminal displays prompt immediately
✅ Commands execute when pressing Enter
✅ All keyboard shortcuts work
✅ Terminal fills entire viewport
✅ Smooth scrolling and rendering
✅ Colors display correctly
✅ Copy/paste works with Ctrl+Shift+C/V
✅ Resize is responsive and smooth