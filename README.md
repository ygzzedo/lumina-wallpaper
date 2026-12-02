# Lumina Wallpaper

Wallpapers animados para Windows — vídeo, imagem/GIF, páginas web e cenas do Wallpaper Engine — rodando **atrás dos ícones da área de trabalho**, leves e com biblioteca local.

Criado e mantido por **Ygor Azevedo**.

## Instalar

Rode `dist/Lumina-Setup-1.0.0.exe`. O assistente mostra os termos de uso, deixa escolher a pasta, cria atalhos e abre o Lumina no fim. Há também `dist/Lumina-Portable-1.0.0.exe`, que roda sem instalar.

Para gerar de novo a partir do código:

```bash
npm install
npm run dist
```

Para desenvolver: `npm start`.

## Recursos

- **Primeira execução**: idioma, termos de uso e, se o Wallpaper Engine estiver instalado, migração das configurações e dos wallpapers ativos.
- **Idiomas**: português (Brasil), inglês e espanhol (automático pelo sistema ou escolhido em Personalizar).
- **Interface de vidro**: no Windows 11 a janela fica translúcida (acrílico do sistema) sobre o wallpaper ao vivo, com barra lateral flutuante (busca com Ctrl F, contadores, indicador da seção atual, cartão "tocando agora" com pausa, mudo e volume geral) que recolhe para uma coluna de ícones. A transparência pode ser desligada em Personalizar.
- **Biblioteca** com busca, tipos, origem, tags, "em uso", ordenação e miniaturas (GIFs animam só ao passar o mouse, se você quiser).
- **Troca ao clicar, OK e Cancelar** como no Wallpaper Engine: clicar já troca o fundo, OK fecha mantendo, Cancelar volta ao anterior.
- **Troca instantânea**: a prévia do wallpaper novo aparece na hora e se funde com a cena quando ela termina de carregar; o som sai e entra em fade, cargas abandonadas são canceladas e as cenas baixam seus arquivos em paralelo.
- **Recuperação automática**: se o processo do wallpaper ou a GPU travarem, o Lumina recria o wallpaper sozinho em vez de ficar parado na imagem estática.
- **Enviar**: adicione wallpapers animados ou estáticos com título, descrição, tags, classificação, autor e miniatura própria.
- **Temas** (Grafite, Meia-noite, Ardósia, Preto total, Claro, Alto contraste) e cor de destaque livre.
- **Personalizar**: tamanho da interface, densidade, cantos, grade, títulos, miniaturas animadas, animações reduzidas.
- **Configurações**: regras de foco/maximizado/tela cheia/bateria, limite de FPS, qualidade das cenas, resolução adaptativa, prioridade, volume, iniciar com o Windows e **substituir o wallpaper do Windows** (opcional; desligar restaura o original).
- **Desempenho**: pausa real (CPU em 0%), limite de FPS, prioridade abaixo do normal, interface liberada da memória ao fechar, resolução adaptativa em cenas pesadas.

## Wallpaper Engine

O Lumina lê a sua biblioteca do Wallpaper Engine **no lugar, sem copiar**, e aparece com novas inscrições automaticamente. Ele não baixa nada dos servidores da Steam; a aba Workshop abre a Steam.

| Tipo | Suporte |
|---|---|
| Vídeo | Completo |
| Web | API do WE (`wallpaperPropertyListener` na mesma ordem do WE, `wallpaperRegisterAudioListener` com o áudio real do PC, "tocando agora" do Windows via `wallpaperRegisterMediaPropertiesListener` e afins), propriedades editáveis (incluindo arquivo/pasta vazios, para o wallpaper usar a mídia própria), FPS e pausa real |
| Cena | Camadas, hierarquia (pais/grupos), animações por keyframes (absolutas e relativas), efeitos (shaders do próprio WE traduzidos para WebGL2), materiais próprios, **puppet warp animado** (malha, ossos e camadas de animação base/aditivas), partículas (sprites, cordas, shaders próprios, resposta ao áudio, profundidade), textos/relógios, SceneScript (incluindo **eventos de mouse** e **eventos de mídia** do Windows), modos de mistura, **bloom**, texturas animadas (inclusive em várias imagens) e de vídeo, sons, parallax |
| Aplicativo / 3D | Não suportado (mostra a prévia); fundos de tela feitos com modelo plano (ex.: `retro`) são renderizados |

Testes automatizados (em `src/main/main.js`, modos `LUMINA_*`):

- **Compilação** de todos os efeitos de todas as cenas instaladas e das 38 demos do WE.
- **Variações**: cada shader de efeito embutido do WE em todas as opções (278 variações, 276 compilam; as 2 restantes exigem iluminação 3D).
- **Renderização com verificação de imagem** (tela preta, cor única) de todas as cenas e demos.
- **Comparação visual com o próprio WE**: capturas de referência de cada wallpaper instalado e pontuação de diferença por imagem (scripts de apoio fora do repositório).

Configurações migradas do WE: FPS, regras de reprodução (foco, maximizado, tela cheia, bateria), iniciar com o Windows, substituir wallpaper, resolução/qualidade, prioridade, idioma e tema, além dos wallpapers ativos por monitor.

Segurança: páginas de terceiros rodam isoladas (origem própria, sandbox, sem acesso a arquivos, câmera, microfone, tela ou localização). Só o reprodutor captura o áudio do sistema, e só quando um wallpaper pede.

## Estrutura

- `src/main/` — processo principal: camada da área de trabalho (Win32/koffi), biblioteca, Wallpaper Engine, migração, sincronização com o wallpaper do Windows, bandeja.
- `src/player/` — reprodutor: `scene.js` (renderizador de cenas), `shader-compat.js` (tradução e reparo de shaders), `scene-extras.js` (SceneScript, textos, partículas), `we-shim.js` (API web do WE), `audio.js`.
- `src/renderer/` — interface. `src/shared/i18n.js` — traduções.
- `build/` — arte e licença do instalador.

## Limitações

- Cenas 3D (modelos e iluminação) e aplicativos do WE não são renderizados.
- Cenas HDR usam uma aproximação do bloom (o renderizador é de 8 bits).
- Cliques chegam aos wallpapers interativos só quando o cursor está sobre a área de trabalho.
- Publicação online de wallpapers depende de um servidor que ainda não existe; o envio vai para a biblioteca local.
- O instalador não é assinado digitalmente, então o Windows SmartScreen pode pedir confirmação.
