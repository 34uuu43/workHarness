{
  "targets": [
    {
      "target_name": "wh_job",
      "sources": [],
      "conditions": [
        [
          "OS=='win'",
          {
            "sources": ["native/winjob.cc"],
            "defines": ["UNICODE", "_UNICODE"],
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": ["/utf-8"]
              }
            }
          }
        ]
      ]
    }
  ]
}
