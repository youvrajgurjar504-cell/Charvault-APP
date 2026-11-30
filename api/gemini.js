'application/json' },
        body: JSON.stringify({
          instances: [{ prompt: imgPrompt }],
          parameters: { sampleCount: 1, aspectRatio: aspectRatio === '9:16' || aspectRatio === '16:9' ? aspectRatio : '1:1' }
        })
      });
      const imagenData = await imagenResp.json();
      const b64 = imagenData?.predictions?.[0]?.bytesBase64Encoded;
      if (imagenResp.ok && b64) {
        return res.status(200).json({
          imageDataUrl: `data:image/png;base64,${b64}`,
          quota
        });
      }

      const errMsg = data?.error?.message || imagenData?.error?.message || 'Image model is not enabled on this API key. You can still upload a reference photo from your gallery!';
      return res.status(400).json({ error: errMsg, quota });
    }

    return res.status(400).json({ error: 'Invalid mode.' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected server error.' });
  }
};
