/** Token warna sama dengan versi lama (index.html di "00 mentahan lama"). */
export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.js'],
  theme: {
    extend: {
      fontFamily: { sans: ['Inter', 'sans-serif'] },
      colors: {
        base: '#080B10',
        sidebar: '#0C1018',
        surface: '#111622',
        surfaceHover: '#161D2C',
        borderdark: '#1D2536',
        limeaccent: '#A3E635'
      }
    }
  }
};
