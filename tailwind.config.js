/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          '"Noto Sans SC"',
          'sans-serif',
        ],
      },
      colors: {
        'sidebar-bg': '#f9f9f9',
        'sidebar-hover': '#ececec',
        'sidebar-active': '#ececec',
        'app-bg': '#ffffff',
        'input-bg': '#f4f4f4',
        'border': '#e5e5e5',
        'text-primary': '#0d0d0d',
        'text-secondary': '#5d5d5d',
        'text-tertiary': '#8f8f8f',
        'brand-green': '#10a37f',
        'brand-green-hover': '#0d8a6b',
      },
    },
  },
  plugins: [],
}
